import { HttpException, Logger, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import type { Namespace, Server, Socket } from 'socket.io';
import type { users } from '../../../generated/prisma/client';
import {
  DtoValidationError,
  validateDto,
} from '../../common/utils/validate-dto.util';
import {
  ChatEventsService,
  conversationRoom,
  userRoom,
  SESSION_ENDED_EVENT,
  joinReplayOn,
} from '../../common/services/chat-events/chat-events.service';
import { PrismaService } from '../../core/services/prisma/prisma.service';
import { SettingService } from '../../core/services/setting/setting.service';
import { verifyChatToken } from '../../common/utils/chat-token.util';
import { fileTicketSession } from '../../common/utils/file-ticket-session';
import { fileTicketKey } from '../../common/utils/file-ticket.util';
import {
  SessionCheckService,
  sessionRecheckSeconds,
} from '../../common/services/session-check/session-check.service';
import { ConversationsService } from '../conversations/conversations.service';
import { MessagesService } from '../messages/messages.service';
import { CallsService } from '../calls/calls.service';
import {
  CallActionDto,
  CallIceCandidateDto,
  CallInviteDto,
  CallMediaStateDto,
  CallSignalDto,
  JoinConversationDto,
  ListMessagesWsDto,
  MarkReadDto,
  TypingDto,
  WsSendMessageDto,
} from './chat.model';
import { callsHardeningOn } from '../../common/utils/calls-flag.util';

interface SocketData {
  user?: users;
  /** P1b: the OMS session reference of the token (revoke push and re-check match on it). */
  sid?: string;
  authenticated?: Promise<void>;
  /** chat-typing-user-rooms: the rooms each open typing:start went to, so stop/disconnect reach the same sockets. */
  typingIn?: Map<string, string[]>;
  /** chat-join-gap: the message:new push sequence when the socket was accepted. */
  pushSeqAtAccept?: number;
}

type AuthenticatedSocket = Socket<any, any, any, SocketData>;

/**
 * chat-typing-user-rooms (G 2026-12-05): typing went only to the conversation room, which a client joins for the
 * open chat, so the /messages list could not show "typing" on other rows. It now also goes to each other active
 * member's user room (one emit to the union, so a socket in both gets it once). Same payload, no content.
 */
export function typingRooms(
  conversation: {
    hash: string;
    members: { user_id: string; left_at: Date | null }[];
  },
  typerId: string,
): string[] {
  const others = new Set(
    conversation.members
      .filter((m) => !m.left_at && m.user_id !== typerId)
      .map((m) => m.user_id),
  );
  return [conversationRoom(conversation.hash), ...[...others].map(userRoom)];
}

interface WsAck<T = unknown> {
  success: boolean;
  data?: T;
  message?: string;
}

const allowedOrigins = (process.env.ALLOW_CORS ?? 'http://localhost:5000')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

@WebSocketGateway({
  namespace: 'chat',
  cors: {
    origin: allowedOrigins.length === 1 ? allowedOrigins[0] : allowedOrigins,
  },
})
export class ChatGateway
  implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect
{
  @WebSocketServer()
  server!: Server;

  private readonly logger = new Logger(ChatGateway.name);
  private readonly onlineSocketCounts = new Map<string, number>();

  constructor(
    private readonly jwtService: JwtService,
    private readonly settingService: SettingService,
    private readonly prismaService: PrismaService,
    private readonly messagesService: MessagesService,
    private readonly conversationsService: ConversationsService,
    private readonly callsService: CallsService,
    private readonly chatEventsService: ChatEventsService,
    private readonly sessionCheck: SessionCheckService,
  ) {}

  afterInit(server: Server) {
    this.chatEventsService.setServer(server);
    // chat-file-links F1 + F2: each socket's copy of a push gets file tickets of its own user and session
    this.chatEventsService.setFileTicketKey(async () =>
      fileTicketKey(await this.settingService.getSecret()),
    );
    // calls C0 (study G13): WebRTC media is peer to peer and outlives the socket, so a revoked OMS session also ends
    // the user's live calls (call:end makes the other side close its peer connection). Per user, not per device:
    // the call rows do not say which device holds the media.
    this.chatEventsService.onSessionEnded((userId) =>
      callsHardeningOn()
        ? this.callsService.endStaleCallsForUser(userId)
        : Promise.resolve(),
    );
    // P1b2 backstop: a socket whose OMS session ended without a revoke push (api down at logout, a disabled
    // organization) still closes within one re-check interval
    const sec = sessionRecheckSeconds();
    if (sec > 0 && this.sessionCheck.config) {
      this.recheckTimer = setInterval(() => {
        void this.recheckSockets(server);
      }, sec * 1000);
      this.recheckTimer.unref();
    }
  }

  onModuleDestroy() {
    if (this.recheckTimer) clearInterval(this.recheckTimer);
  }

  private recheckTimer: NodeJS.Timeout | null = null;
  private rechecking = false;

  /**
   * P1b2: re-asks the api for each socket on THIS instance (8 at a time). Only an answer of "revoked" closes a
   * socket; an api that is down keeps open sockets open (they were checked at their handshake, and a short api
   * outage must not drop every user).
   */
  async recheckSockets(server: Server): Promise<number> {
    if (this.rechecking) return 0;
    this.rechecking = true;
    let ended = 0;
    try {
      // a namespaced gateway is handed its Namespace (typed Server by Nest): its local sockets are a Map
      const local = (server as unknown as Namespace).sockets;
      const sockets = [...local.values()] as AuthenticatedSocket[];
      for (let i = 0; i < sockets.length; i += 8) {
        await Promise.all(
          sockets.slice(i, i + 8).map(async (s) => {
            const user = s.data.user;
            if (!user || !s.connected) return;
            const r = await this.sessionCheck.check(user.id, s.data.sid);
            if (r !== 'revoked' && r !== 'no_sid') return;
            s.emit('exception', SESSION_ENDED_EVENT);
            s.disconnect(true);
            ended++;
            await this.chatEventsService.runSessionEnded(user.id);
          }),
        );
      }
    } finally {
      this.rechecking = false;
    }
    if (ended)
      this.logger.log(
        JSON.stringify({ event: 'chat.socket.recheck_ended', ended }),
      );
    return ended;
  }

  handleConnection(client: AuthenticatedSocket) {
    // chat-join-gap: pushes after this one and before the room join are replayed to this socket once it joins
    client.data.pushSeqAtAccept = this.chatEventsService.pushSeq();
    client.data.authenticated = this.authenticate(client);
  }

  private async authenticate(client: AuthenticatedSocket): Promise<void> {
    try {
      const token = this.extractToken(client);
      if (!token) throw new Error('missing token');

      const secret = await this.settingService.getSecret();
      const payload = await verifyChatToken(this.jwtService, token, secret);

      const user = await this.prismaService.users.findUnique({
        where: { id: payload.sub },
      });

      if (!user || user.oauth_client_id !== payload.client_id)
        throw new Error('invalid token');

      // P1b: the OMS session must still be active (checked on every handshake, so on every reconnect too)
      const session = await this.sessionCheck.check(user.id, payload.sid);
      if (session !== 'active') {
        this.logger.warn(
          JSON.stringify({
            event: 'chat.socket.refused',
            reason: session,
            user: user.id,
          }),
        );
        const unavailable =
          session === 'unavailable' || session === 'not_configured';
        client.emit(
          'exception',
          unavailable
            ? {
                code: 'SESSION_CHECK_UNAVAILABLE',
                message:
                  'Chat cannot confirm your session now. Please try again.||ជជែកមិនអាចបញ្ជាក់វគ្គរបស់អ្នកបានទេ។ សូមព្យាយាមម្ដងទៀត។',
              }
            : SESSION_ENDED_EVENT,
        );
        client.disconnect(true);
        return;
      }

      client.data.user = user;
      client.data.sid = payload.sid;
      // chat-join-gap: with the in-memory adapter the socket is in its room once join() returns, so a push after
      // this read reaches it live and the ones since the accept are sent now (same tick: none in between, in order)
      const joined = client.join(userRoom(user.id));
      this.replayMissed(client, user.id);
      await joined;
      // chat-list-join-gap: from here every push reaches this socket live; only message:new is replayed, so a client
      // reads its lists after this (a pin, a new group or a rename before it is in that read). To this socket only.
      client.emit('socket:joined', {});
      await this.markOnline(user.id);
      await this.sendPresenceSnapshot(client, user.id);
    } catch (error) {
      this.logger.warn(
        `WS authentication failed: ${error instanceof Error ? error.message : error}`,
      );
      client.emit('exception', {
        message: 'Unauthorize access is not allowed||បាត់កូដសម្គាល់កម្មវិធី!',
      });
      client.disconnect(true);
    }
  }

  /** chat-join-gap: the message:new pushes this socket missed between its accept and its room join, once each. */
  private replayMissed(client: AuthenticatedSocket, userId: string): number {
    if (!joinReplayOn()) return 0;
    const from = client.data.pushSeqAtAccept;
    if (typeof from !== 'number') return 0;
    const missed = this.chatEventsService.missedNew(
      userId,
      from,
      this.chatEventsService.pushSeq(),
    );
    // chat-file-links: each replayed push signed for this socket, like a live one
    this.chatEventsService.replayTo(client, missed);
    if (missed.length)
      this.logger.log(
        JSON.stringify({
          event: 'chat.socket.join_replay',
          user: userId,
          replayed: missed.length,
        }),
      );
    return missed.length;
  }

  async handleDisconnect(client: AuthenticatedSocket): Promise<void> {
    // authenticate() may still be in flight when the socket disconnects (e.g. a fast
    // reconnect/navigation); wait for it so markOnline() can never fire after this.
    if (client.data.authenticated) await client.data.authenticated;

    const user = client.data.user;
    if (!user) return;

    // this.logger.debug(`user ${user.id} disconnected`);

    for (const [conversationHash, rooms] of client.data.typingIn ?? []) {
      client.to(rooms).emit('typing:stop', {
        conversation_hash: conversationHash,
        user_id: user.id,
      });
    }

    await this.markOffline(user.id);
  }

  private async markOnline(userId: string): Promise<void> {
    const count = (this.onlineSocketCounts.get(userId) ?? 0) + 1;
    this.onlineSocketCounts.set(userId, count);
    if (count === 1) await this.broadcastPresence(userId, 'presence:online');
  }

  private async markOffline(userId: string): Promise<void> {
    const count = (this.onlineSocketCounts.get(userId) ?? 1) - 1;
    if (count <= 0) {
      this.onlineSocketCounts.delete(userId);

      // Best-effort: record "last seen" the moment they go fully offline (no
      // sockets left). A failure here shouldn't stop the presence broadcast.
      let lastSeenAt: Date | null = null;
      try {
        const updated = await this.prismaService.users.update({
          where: { id: userId },
          data: { last_seen_at: new Date() },
          select: { last_seen_at: true },
        });
        lastSeenAt = updated.last_seen_at;
      } catch (error) {
        this.logger.warn(
          `Failed to record last_seen_at for ${userId}: ${error instanceof Error ? error.message : error}`,
        );
      }

      // Best-effort: same reasoning as last_seen_at above — a failure here
      // shouldn't stop the presence broadcast.
      try {
        await this.callsService.endStaleCallsForUser(userId);
      } catch (error) {
        this.logger.warn(
          `Failed to end stale calls for ${userId}: ${error instanceof Error ? error.message : error}`,
        );
      }

      await this.broadcastPresence(userId, 'presence:offline', lastSeenAt);
    } else {
      this.onlineSocketCounts.set(userId, count);
    }
  }

  private async broadcastPresence(
    userId: string,
    event: 'presence:online' | 'presence:offline',
    lastSeenAt?: Date | null,
  ): Promise<void> {
    const contactIds =
      await this.conversationsService.listContactUserIds(userId);
    this.chatEventsService.notifyUsers(contactIds, event, {
      user_id: userId,
      ...(lastSeenAt !== undefined ? { last_seen_at: lastSeenAt } : {}),
    });
  }

  private async sendPresenceSnapshot(
    client: AuthenticatedSocket,
    userId: string,
  ): Promise<void> {
    try {
      const contactIds =
        await this.conversationsService.listContactUserIds(userId);
      if (contactIds.length === 0) return;

      const contacts = await this.prismaService.users.findMany({
        where: { id: { in: contactIds } },
        select: { id: true, last_seen_at: true },
      });

      client.emit(
        'presence:list',
        contacts.map((contact) => {
          const online = this.onlineSocketCounts.has(contact.id);
          return {
            user_id: contact.id,
            online,
            last_seen_at: online ? null : contact.last_seen_at,
          };
        }),
      );
    } catch (error) {
      this.logger.warn(
        `Failed to send presence snapshot to ${userId}: ${error instanceof Error ? error.message : error}`,
      );
    }
  }

  @SubscribeMessage('conversation:join')
  async onJoinConversation(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() body: unknown,
  ): Promise<WsAck<{ conversation_hash: string }>> {
    return this.handle(client, async (user) => {
      const dto = await validateDto(JoinConversationDto, body);

      const conversation = await this.conversationsService.assertMembership(
        dto.conversation_hash,
        user.id,
      );

      await client.join(conversationRoom(conversation.hash));

      return { conversation_hash: conversation.hash };
    });
  }

  @SubscribeMessage('conversation:leave')
  async onLeaveConversation(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() body: unknown,
  ): Promise<WsAck<{ conversation_hash: string }>> {
    return this.handle(client, async () => {
      const dto = await validateDto(JoinConversationDto, body);
      await client.leave(conversationRoom(dto.conversation_hash));
      return { conversation_hash: dto.conversation_hash };
    });
  }

  @SubscribeMessage('message:send')
  async onSendMessage(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() body: unknown,
  ): Promise<WsAck> {
    return this.handle(client, async (user) => {
      const dto = await validateDto(WsSendMessageDto, body);

      return this.messagesService.sendMessage(user.id, dto.conversation_hash, {
        content: dto.body,
        type: dto.type,
        replied_message_hash: dto.replied_message_hash,
        attachments: dto.attachments,
        topic_hash: dto.topic_hash,
        quote: dto.quote,
        silent: dto.silent,
        link_preview: dto.link_preview,
      });
    });
  }

  @SubscribeMessage('message:read')
  async onMarkRead(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() body: unknown,
  ): Promise<WsAck> {
    return this.handle(client, async (user) => {
      const dto = await validateDto(MarkReadDto, body);

      return this.messagesService.markConversationRead(
        user.id,
        dto.conversation_hash,
        dto.topic_hash,
      );
    });
  }

  @SubscribeMessage('typing:start')
  async onTypingStart(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() body: unknown,
  ): Promise<WsAck<{ conversation_hash: string }>> {
    return this.emitTyping(client, body, 'typing:start');
  }

  @SubscribeMessage('typing:stop')
  async onTypingStop(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() body: unknown,
  ): Promise<WsAck<{ conversation_hash: string }>> {
    return this.emitTyping(client, body, 'typing:stop');
  }

  private async emitTyping(
    client: AuthenticatedSocket,
    body: unknown,
    event: 'typing:start' | 'typing:stop',
  ): Promise<WsAck<{ conversation_hash: string }>> {
    return this.handle(client, async (user) => {
      const dto = await validateDto(TypingDto, body);

      const conversation = await this.conversationsService.assertMembership(
        dto.conversation_hash,
        user.id,
      );
      const now = typingRooms(conversation, user.id);
      let rooms = now;
      if (event === 'typing:start') {
        (client.data.typingIn ??= new Map()).set(dto.conversation_hash, now);
      } else {
        // a stop reaches everyone the start reached, and anyone new
        const before = client.data.typingIn?.get(dto.conversation_hash) ?? [];
        rooms = [...new Set([...now, ...before])];
        client.data.typingIn?.delete(dto.conversation_hash);
      }

      client.to(rooms).emit(event, {
        conversation_hash: dto.conversation_hash,
        user_id: user.id,
      });

      return { conversation_hash: dto.conversation_hash };
    });
  }

  @SubscribeMessage('list_messages')
  async onListMessages(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() body: unknown,
  ): Promise<WsAck> {
    return this.handle(client, async (user) => {
      const dto = await validateDto(ListMessagesWsDto, body);

      return this.messagesService.listMessages(
        user.id,
        dto.conversation_hash,
        dto,
      );
    });
  }

  @SubscribeMessage('call:invite')
  async onCallInvite(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() body: unknown,
  ): Promise<WsAck> {
    return this.handle(client, async (user) => {
      const dto = await validateDto(CallInviteDto, body);
      return this.callsService.initiateCall(
        user.id,
        dto.conversation_hash,
        dto.type,
        dto.participant_user_ids,
      );
    });
  }

  @SubscribeMessage('call:ring')
  async onCallRing(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() body: unknown,
  ): Promise<WsAck> {
    return this.handle(client, async (user) => {
      const dto = await validateDto(CallActionDto, body);
      return this.callsService.ring(user.id, dto.call_hash);
    });
  }

  @SubscribeMessage('call:answer')
  async onCallAnswer(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() body: unknown,
  ): Promise<WsAck> {
    return this.handle(client, async (user) => {
      const dto = await validateDto(CallSignalDto, body);
      return this.callsService.answer(
        user.id,
        dto.call_hash,
        dto.target_user_id,
        dto.signal,
      );
    });
  }

  @SubscribeMessage('call:reject')
  async onCallReject(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() body: unknown,
  ): Promise<WsAck> {
    return this.handle(client, async (user) => {
      const dto = await validateDto(CallActionDto, body);
      return this.callsService.reject(user.id, dto.call_hash);
    });
  }

  @SubscribeMessage('call:ice-candidate')
  async onCallIceCandidate(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() body: unknown,
  ): Promise<WsAck<{ call_hash: string }>> {
    return this.handle(client, async (user) => {
      const dto = await validateDto(CallIceCandidateDto, body);
      await this.callsService.relayIceCandidate(
        user.id,
        dto.call_hash,
        dto.target_user_id,
        dto.signal,
      );
      return { call_hash: dto.call_hash };
    });
  }

  @SubscribeMessage('call:media-state')
  async onCallMediaState(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() body: unknown,
  ): Promise<WsAck<{ call_hash: string }>> {
    return this.handle(client, async (user) => {
      const dto = await validateDto(CallMediaStateDto, body);
      await this.callsService.relayMediaState(
        user.id,
        dto.call_hash,
        dto.video_enabled,
        dto.audio_enabled,
      );
      return { call_hash: dto.call_hash };
    });
  }

  @SubscribeMessage('call:end')
  async onCallEnd(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() body: unknown,
  ): Promise<WsAck> {
    return this.handle(client, async (user) => {
      const dto = await validateDto(CallActionDto, body);
      return this.callsService.endCall(user.id, dto.call_hash);
    });
  }

  private async handle<T>(
    client: AuthenticatedSocket,
    fn: (user: users) => Promise<T>,
  ): Promise<WsAck<T>> {
    try {
      if (client.data.authenticated) await client.data.authenticated;

      const user = client.data.user;
      if (!user)
        throw new UnauthorizedException(
          'Unauthorize access is not allowed||បាត់កូដសម្គាល់កម្មវិធី!',
        );

      // chat-file-links: the file addresses in the answer carry this socket's OMS session
      const data = await fileTicketSession.run(
        { userId: () => client.data.user?.id, sid: () => client.data.sid },
        () => fn(user),
      );
      return { success: true, data };
    } catch (error) {
      if (error instanceof DtoValidationError)
        return { success: false, message: error.message };

      if (error instanceof HttpException)
        return { success: false, message: error.message };

      // this.logger.error(
      //   `WS handler failed: ${error instanceof Error ? (error.stack ?? error.message) : error}`,
      // );
      return { success: false, message: 'Something went wrong!' };
    }
  }

  private extractToken(client: AuthenticatedSocket): string | null {
    const authHeader = client.handshake.headers.authorization;
    if (authHeader) {
      const [bearer, jwtToken] = authHeader.split(' ');
      if (bearer === 'Bearer' && jwtToken) return jwtToken;
    }

    const authToken = client.handshake.auth?.token as string | undefined;
    if (authToken) return authToken;

    return null;
  }
}
