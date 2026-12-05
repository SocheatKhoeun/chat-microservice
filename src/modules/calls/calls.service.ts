import { createHmac } from 'node:crypto';
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../../core/services/prisma/prisma.service';
import { SettingService } from '../../core/services/setting/setting.service';
import { ChatEventsService } from '../../common/services/chat-events/chat-events.service';
import { generateHash } from '../../common/utils/generate-hash.util';
import {
  call_participant_status,
  call_status,
  call_type,
  conversation_type,
} from '../../../generated/prisma/enums';
import { chatRateLimiter } from '../../common/services/rate-limit/rate-limit';
import {
  callsC1On,
  callsHardeningOn,
} from '../../common/utils/calls-flag.util';
import { CallMissedService } from '../../common/services/call-missed/call-missed.service';
import { BlocksService } from '../blocks/blocks.service';
import { ConversationsService } from '../conversations/conversations.service';
import {
  AuditCallDto,
  AuditCallListDto,
  AuditCallsQueryDto,
  CallListResponseDto,
  CallResponseDto,
  IceServerDto,
  ListCallsQueryDto,
  TurnCredentialsResponseDto,
} from './calls.model';

// calls C1: the conversation's hash rides along (read only when CHAT_CALLS=on, see CallResponseDto)
const callInclude = {
  participants: true,
  conversation: { select: { hash: true, type: true } },
} as const;

/** Calls C1 audit read: at most this many days per query (12 months of call metadata are kept, study D3). */
export const AUDIT_MAX_DAYS = 366;
const DAY_MS = 86_400_000;
type CallWithParts = {
  participants: { user_id: string; status: call_participant_status | null }[];
  conversation?: { hash: string; type: conversation_type | null } | null;
};

const liveParticipationWhere = (userId: string) => ({
  user_id: userId,
  status: {
    in: [
      call_participant_status.invited,
      call_participant_status.ringing,
      call_participant_status.joined,
    ],
  },
  call: { status: { in: [call_status.ringing, call_status.active] } },
});

/**
 * Calls C0: an unanswered call becomes `missed` after this many seconds (env CHAT_CALL_RING_TIMEOUT_S, 10-300). The
 * default 90 s is longer than the installed Flutter app's own dial timeout (78 s), so the app always ends first and
 * sees nothing new; the server only closes calls a client abandoned (app killed, network lost).
 */
export const RING_TIMEOUT_DEFAULT_S = 90;
export function ringTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.CHAT_CALL_RING_TIMEOUT_S?.trim();
  const n = raw && /^\d{1,3}$/.test(raw) ? Number(raw) : RING_TIMEOUT_DEFAULT_S;
  return (n >= 10 && n <= 300 ? n : RING_TIMEOUT_DEFAULT_S) * 1000;
}

/** Rate-limit a call action only when the C0 server flag is on. */
function assertCallRate(action: 'call_invite' | 'call_signal', userId: string) {
  if (callsHardeningOn()) chatRateLimiter.assert(action, userId);
}

export const CALL_BLOCKED_MESSAGE =
  'You cannot call this user!||អ្នកមិនអាចហៅអ្នកប្រើប្រាស់នេះបានទេ!';

@Injectable()
export class CallsService implements OnModuleDestroy {
  private readonly logger = new Logger(CallsService.name);
  /** call id -> the timer that turns it `missed` if nobody answers (one chat node; a restart is caught lazily). */
  private readonly ringTimers = new Map<number, NodeJS.Timeout>();

  constructor(
    private readonly prismaService: PrismaService,
    private readonly conversationsService: ConversationsService,
    private readonly chatEventsService: ChatEventsService,
    private readonly settingService: SettingService,
    private readonly blocksService: BlocksService,
    @Optional() private readonly callMissed?: CallMissedService,
  ) {}

  onModuleDestroy(): void {
    for (const t of this.ringTimers.values()) clearTimeout(t);
    this.ringTimers.clear();
  }

  async getTurnCredentials(
    userId: string,
  ): Promise<TurnCredentialsResponseDto> {
    const { secret, urls, ttlSeconds } =
      await this.settingService.getTurnSettings();

    const expiresAt = Math.floor(Date.now() / 1000) + ttlSeconds;
    const username = `${expiresAt}:${userId}`;
    const credential = createHmac('sha1', secret)
      .update(username)
      .digest('base64');

    const iceServers = urls.map(
      (url) =>
        url.startsWith('turn:') || url.startsWith('turns:')
          ? new IceServerDto({ urls: url, username, credential })
          : new IceServerDto({ urls: url }), // stun: needs no credentials
    );

    return new TurnCredentialsResponseDto(iceServers);
  }

  async listCalls(
    currentUserId: string,
    conversationHash: string,
    query: ListCallsQueryDto,
  ): Promise<CallListResponseDto> {
    const conversation = await this.conversationsService.assertMembership(
      conversationHash,
      currentUserId,
    );

    const limit = query.limit ?? 20;

    const found = await this.prismaService.calls.findMany({
      where: {
        conversation_id: conversation.id,
        ...(query.cursor ? { id: { lt: query.cursor } } : {}),
      },
      include: callInclude,
      orderBy: { id: 'desc' },
      take: limit,
    });

    const next_cursor =
      found.length === limit ? found[found.length - 1].id : null;

    const data = found.map((call) => new CallResponseDto(call));

    return new CallListResponseDto({ data, next_cursor });
  }

  async initiateCall(
    currentUserId: string,
    conversationHash: string,
    type: call_type,
    participantUserIds?: string[],
  ): Promise<CallResponseDto> {
    // calls C0 (study G4): starting a call rings people; 5 a minute per user
    assertCallRate('call_invite', currentUserId);
    const conversation = await this.conversationsService.assertMembership(
      conversationHash,
      currentUserId,
    );
    // sec-oms-11b: a pending requester adds no content
    this.conversationsService.assertNotPendingRequester(
      conversation,
      currentUserId,
    );

    const memberIds = new Set(
      conversation.members
        .filter((member) => !member.left_at && member.user_id !== currentUserId)
        .map((member) => member.user_id),
    );

    // The caller can ring a subset of the conversation instead of everyone —
    // but only actual, still-present members; never trust an arbitrary id.
    const wanted = participantUserIds
      ? [...new Set(participantUserIds)].filter((id) => memberIds.has(id))
      : [...memberIds];

    // calls C0 (study G3): a block either way means no ring. A direct call is refused outright (as messages are);
    // a group call simply skips the people the caller blocked or who blocked the caller.
    const blocked = new Set<string>();
    if (callsHardeningOn())
      for (const id of wanted)
        if (await this.blocksService.isBlockedEitherWay(currentUserId, id))
          blocked.add(id);
    if (blocked.size && conversation.type === conversation_type.direct)
      throw new ForbiddenException(CALL_BLOCKED_MESSAGE);
    const inviteeIds = wanted.filter((id) => !blocked.has(id));
    if (inviteeIds.length === 0 && blocked.size)
      throw new ForbiddenException(CALL_BLOCKED_MESSAGE);

    if (inviteeIds.length === 0)
      throw new BadRequestException(
        'There is no one else in this conversation to call!||គ្មាននរណាម្នាក់ផ្សេងទៀតនៅក្នុងការសន្ទនានេះដើម្បីហៅទេ!',
      );

    let existingCall = await this.prismaService.calls.findFirst({
      where: {
        conversation_id: conversation.id,
        status: { in: [call_status.ringing, call_status.active] },
      },
    });

    // a ringing call older than the ring timeout (its timer died with a restart) is closed as missed first
    if (
      callsHardeningOn() &&
      existingCall?.status === call_status.ringing &&
      existingCall.started_at &&
      Date.now() - existingCall.started_at.getTime() >= ringTimeoutMs()
    ) {
      await this.expireRinging(existingCall.id);
      existingCall = null;
    }

    if (existingCall)
      throw new BadRequestException(
        'There is already an active call in this conversation!||មានការហៅមួយកំពុងដំណើរការរួចហើយក្នុងការសន្ទនានេះ!',
      );

    const call = await this.prismaService.$transaction(async (tx) => {
      const created = await tx.calls.create({
        data: {
          hash: generateHash(),
          conversation_id: conversation.id,
          caller_id: currentUserId,
          type,
          status: call_status.ringing,
          started_at: new Date(),
        },
      });

      await tx.call_participants.createMany({
        data: [
          {
            call_id: created.id,
            user_id: currentUserId,
            status: call_participant_status.joined,
          },
          ...inviteeIds.map((user_id) => ({
            call_id: created.id,
            user_id,
            status: call_participant_status.invited,
          })),
        ],
      });

      return tx.calls.findUniqueOrThrow({
        where: { id: created.id },
        include: callInclude,
      });
    });

    const response = new CallResponseDto(call);
    this.broadcast(call, 'call:invite', response);
    if (callsHardeningOn()) this.armRingTimer(call.id);
    return response;
  }

  /** Calls C0: nobody answered within the ring timeout -> the call and its unanswered invitees become `missed`. */
  private armRingTimer(callId: number): void {
    this.clearRingTimer(callId);
    const t = setTimeout(() => {
      this.ringTimers.delete(callId);
      this.expireRinging(callId).catch((error: unknown) =>
        this.logger.warn(
          `ring timeout for call ${callId} failed: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
    }, ringTimeoutMs());
    t.unref();
    this.ringTimers.set(callId, t);
  }

  private clearRingTimer(callId: number): void {
    const t = this.ringTimers.get(callId);
    if (t) clearTimeout(t);
    this.ringTimers.delete(callId);
  }

  /** Closes a call that is still `ringing` as `missed`; a call answered or ended meanwhile is left alone. */
  async expireRinging(callId: number): Promise<boolean> {
    const now = new Date();
    const { count } = await this.prismaService.calls.updateMany({
      where: { id: callId, status: call_status.ringing },
      data: { status: call_status.missed, ended_at: now },
    });
    if (!count) return false;
    const before = await this.reload(callId);
    await this.prismaService.$transaction([
      this.prismaService.call_participants.updateMany({
        where: {
          call_id: callId,
          status: {
            in: [
              call_participant_status.invited,
              call_participant_status.ringing,
            ],
          },
        },
        data: { status: call_participant_status.missed },
      }),
      this.prismaService.call_participants.updateMany({
        where: { call_id: callId, status: call_participant_status.joined },
        data: { status: call_participant_status.left, left_at: now },
      }),
    ]);
    const updated = await this.reload(callId);
    this.broadcast(updated, 'call:end', {
      call_hash: updated.hash,
      user_id: updated.caller_id,
      status: updated.status,
      ended_at: updated.ended_at,
    });
    this.noticeMissed(before, updated);
    return true;
  }

  /**
   * Calls C1 (CHAT_CALLS=on): the invitees who were still invited/ringing in `before` and are `missed` in `after` get
   * one missed-call notice through the OMS api (the bell). Never the caller; fire and forget, never throws.
   */
  private noticeMissed(
    before: CallWithParts,
    after: CallWithParts & {
      hash: string | null;
      caller_id: string;
      type: call_type | null;
      ended_at: Date | null;
    },
  ): void {
    if (!callsC1On() || !this.callMissed) return;
    const pending = new Set(
      before.participants
        .filter(
          (p) =>
            p.status === call_participant_status.invited ||
            p.status === call_participant_status.ringing,
        )
        .map((p) => p.user_id),
    );
    const userIds = after.participants
      .filter(
        (p) =>
          p.user_id !== after.caller_id &&
          pending.has(p.user_id) &&
          p.status === call_participant_status.missed,
      )
      .map((p) => p.user_id);
    const conv = after.conversation;
    if (!userIds.length || !after.hash || !conv?.hash) return;
    void this.callMissed
      .send({
        call_hash: after.hash,
        conversation_hash: conv.hash,
        conversation_type:
          conv.type === conversation_type.group ? 'group' : 'direct',
        caller_id: after.caller_id,
        user_ids: userIds,
        type: after.type === call_type.video ? 'video' : 'audio',
        at: (after.ended_at ?? new Date()).toISOString(),
      })
      .catch(() => undefined);
  }

  async ring(
    currentUserId: string,
    callHash: string,
  ): Promise<CallResponseDto> {
    assertCallRate('call_signal', currentUserId);
    const call = await this.getCallForParticipant(currentUserId, callHash);
    const participant = this.findParticipant(call, currentUserId);

    if (participant.status === call_participant_status.invited) {
      await this.prismaService.call_participants.update({
        where: { id: participant.id },
        data: { status: call_participant_status.ringing },
      });
    }

    const updated = await this.reload(call.id);
    this.broadcast(updated, 'call:ring', {
      call_hash: callHash,
      user_id: currentUserId,
    });
    return new CallResponseDto(updated);
  }

  async answer(
    currentUserId: string,
    callHash: string,
    targetUserId: string,
    signal: unknown,
  ): Promise<CallResponseDto> {
    assertCallRate('call_signal', currentUserId);
    const call = await this.getCallForParticipant(currentUserId, callHash);

    if (
      call.status === call_status.ended ||
      call.status === call_status.cancelled ||
      (callsHardeningOn() &&
        (call.status === call_status.missed ||
          call.status === call_status.rejected))
    )
      throw new BadRequestException(
        'This call has already ended!||ការហៅនេះបានបញ្ចប់រួចហើយ!',
      );

    const participant = this.findParticipant(call, currentUserId);
    this.findParticipant(call, targetUserId);

    await this.prismaService.$transaction([
      this.prismaService.call_participants.update({
        where: { id: participant.id },
        data: { status: call_participant_status.joined, joined_at: new Date() },
      }),
      ...(call.status === call_status.ringing
        ? [
            this.prismaService.calls.update({
              where: { id: call.id },
              data: { status: call_status.active, answered_at: new Date() },
            }),
          ]
        : []),
    ]);

    this.clearRingTimer(call.id);
    const updated = await this.reload(call.id);

    this.broadcast(updated, 'call:participant-joined', {
      call_hash: callHash,
      user_id: currentUserId,
      status: updated.status,
    });
    this.chatEventsService.safeBroadcast(() =>
      this.chatEventsService.notifyUser(targetUserId, 'call:answer', {
        call_hash: callHash,
        user_id: currentUserId,
        signal,
      }),
    );

    return new CallResponseDto(updated);
  }

  async reject(
    currentUserId: string,
    callHash: string,
  ): Promise<CallResponseDto> {
    const call = await this.getCallForParticipant(currentUserId, callHash);

    if (currentUserId === call.caller_id)
      throw new BadRequestException(
        "The caller can't reject their own call — use call:end to cancel it!||អ្នកហៅមិនអាចបដិសេធការហៅរបស់ខ្លួនឯងបានទេ សូមប្រើ call:end ដើម្បីលុបចោល!",
      );

    const participant = this.findParticipant(call, currentUserId);

    await this.prismaService.call_participants.update({
      where: { id: participant.id },
      data: { status: call_participant_status.rejected },
    });

    let updated = await this.reload(call.id);

    // If the call was never answered and nobody besides the caller is still
    // invited/ringing, it never really connected — close it out as rejected.
    const stillPending = updated.participants.some(
      (p) =>
        p.user_id !== updated.caller_id &&
        (p.status === call_participant_status.invited ||
          p.status === call_participant_status.ringing),
    );
    const anyoneElseJoined = updated.participants.some(
      (p) =>
        p.user_id !== updated.caller_id &&
        p.status === call_participant_status.joined,
    );

    if (
      !stillPending &&
      !anyoneElseJoined &&
      updated.status === call_status.ringing
    ) {
      await this.prismaService.calls.update({
        where: { id: updated.id },
        data: { status: call_status.rejected, ended_at: new Date() },
      });
      this.clearRingTimer(call.id);
      updated = await this.reload(call.id);
    }

    this.broadcast(updated, 'call:reject', {
      call_hash: callHash,
      user_id: currentUserId,
      status: updated.status,
    });

    return new CallResponseDto(updated);
  }

  async relayIceCandidate(
    currentUserId: string,
    callHash: string,
    targetUserId: string,
    signal: unknown,
  ): Promise<void> {
    assertCallRate('call_signal', currentUserId);
    const call = await this.getCallForParticipant(currentUserId, callHash);
    // Must also be a call participant, so a candidate can't be relayed to someone outside the call.
    this.findParticipant(call, targetUserId);

    this.chatEventsService.safeBroadcast(() =>
      this.chatEventsService.notifyUser(targetUserId, 'call:ice-candidate', {
        call_hash: callHash,
        user_id: currentUserId,
        signal,
      }),
    );
  }

  async relayMediaState(
    currentUserId: string,
    callHash: string,
    videoEnabled: boolean,
    audioEnabled: boolean,
  ): Promise<void> {
    assertCallRate('call_signal', currentUserId);
    const call = await this.getCallForParticipant(currentUserId, callHash);
    const otherParticipantIds = call.participants
      .map((p) => p.user_id)
      .filter((id) => id !== currentUserId);

    this.chatEventsService.safeBroadcast(() =>
      this.chatEventsService.notifyUsers(
        otherParticipantIds,
        'call:media-state',
        {
          call_hash: callHash,
          user_id: currentUserId,
          video_enabled: videoEnabled,
          audio_enabled: audioEnabled,
        },
      ),
    );
  }

  async endCall(
    currentUserId: string,
    callHash: string,
  ): Promise<CallResponseDto> {
    const call = await this.getCallForParticipant(currentUserId, callHash);
    const participant = this.findParticipant(call, currentUserId);

    if (participant.status === call_participant_status.left)
      return new CallResponseDto(call); // already left — idempotent

    const wasNeverAnswered = call.status === call_status.ringing;
    const isOwner = currentUserId === call.caller_id;

    await this.prismaService.call_participants.update({
      where: { id: participant.id },
      data: { status: call_participant_status.left, left_at: new Date() },
    });

    let updated = await this.reload(call.id);

    const joinedCount = updated.participants.filter(
      (p) => p.status === call_participant_status.joined,
    ).length;

    if (isOwner || joinedCount < 2) {
      const before = updated;
      await this.prismaService.$transaction([
        this.prismaService.calls.update({
          where: { id: updated.id },
          data: {
            status: wasNeverAnswered
              ? call_status.cancelled
              : call_status.ended,
            ended_at: new Date(),
          },
        }),
        // Anyone still invited/ringing when the call ends never actually answered.
        this.prismaService.call_participants.updateMany({
          where: {
            call_id: updated.id,
            status: {
              in: [
                call_participant_status.invited,
                call_participant_status.ringing,
              ],
            },
          },
          data: { status: call_participant_status.missed },
        }),
        this.prismaService.call_participants.updateMany({
          where: {
            call_id: updated.id,
            status: call_participant_status.joined,
          },
          data: { status: call_participant_status.left, left_at: new Date() },
        }),
      ]);
      this.clearRingTimer(call.id);
      updated = await this.reload(call.id);
      this.noticeMissed(before, updated);
    }

    this.broadcast(updated, 'call:end', {
      call_hash: callHash,
      user_id: currentUserId,
      status: updated.status,
      ended_at: updated.ended_at,
    });

    return new CallResponseDto(updated);
  }

  /**
   * Calls C1 audit read (trusted client only, CHAT_CALLS=on): metadata of the calls whose caller is a user of this
   * client, newest first, in [from, to) by start time. Who, type, outcome and times; never media, SDP or messages.
   */
  async listForAudit(
    clientId: number,
    query: AuditCallsQueryDto,
  ): Promise<AuditCallListDto> {
    if (!callsC1On()) throw new NotFoundException('Not found!||រកមិនឃើញ!');
    const to = query.to ? new Date(query.to) : new Date();
    const from = query.from
      ? new Date(query.from)
      : new Date(to.getTime() - 30 * DAY_MS);
    if (
      Number.isNaN(from.getTime()) ||
      Number.isNaN(to.getTime()) ||
      from >= to ||
      to.getTime() - from.getTime() > AUDIT_MAX_DAYS * DAY_MS
    )
      throw new BadRequestException(
        `from must be before to, at most ${AUDIT_MAX_DAYS} days apart!||ចន្លោះកាលបរិច្ឆេទមិនត្រឹមត្រូវ!`,
      );
    const limit = query.limit ?? 50;
    const rows = await this.prismaService.calls.findMany({
      where: {
        caller: { oauth_client_id: clientId },
        started_at: { gte: from, lt: to },
        ...(query.cursor ? { id: { lt: query.cursor } } : {}),
        ...(query.user_id
          ? { participants: { some: { user_id: query.user_id } } }
          : {}),
      },
      include: callInclude,
      orderBy: { id: 'desc' },
      take: limit,
    });
    return new AuditCallListDto({
      data: rows.map((r) => new AuditCallDto(r)),
      next_cursor: rows.length === limit ? rows[rows.length - 1].id : null,
    });
  }

  async endStaleCallsForUser(userId: string): Promise<void> {
    const staleParticipations =
      await this.prismaService.call_participants.findMany({
        where: liveParticipationWhere(userId),
        include: { call: true },
      });

    for (const participation of staleParticipations) {
      if (!participation.call.hash) continue; // shouldn't happen — always set on creation
      await this.endCall(userId, participation.call.hash);
    }
  }

  async listActiveCalls(currentUserId: string): Promise<CallListResponseDto> {
    const participations = await this.prismaService.call_participants.findMany({
      where: liveParticipationWhere(currentUserId),
      include: { call: { include: callInclude } },
      orderBy: { call_id: 'desc' },
    });

    const data = participations.map((p) => new CallResponseDto(p.call));
    return new CallListResponseDto({ data, next_cursor: null });
  }

  private async getCallForParticipant(userId: string, callHash: string) {
    const call = await this.prismaService.calls.findUnique({
      where: { hash: callHash },
      include: callInclude,
    });

    if (!call) throw new NotFoundException('Call not found!||រកមិនឃើញការហៅ!');

    this.findParticipant(call, userId);

    return call;
  }

  private findParticipant(
    call: {
      participants: {
        id: number;
        user_id: string;
        status: call_participant_status | null;
      }[];
    },
    userId: string,
  ) {
    const participant = call.participants.find((p) => p.user_id === userId);
    if (!participant)
      throw new ForbiddenException(
        'You are not a participant in this call!||អ្នកមិនមែនជាអ្នកចូលរួមក្នុងការហៅនេះទេ!',
      );
    return participant;
  }

  private async reload(callId: number) {
    return this.prismaService.calls.findUniqueOrThrow({
      where: { id: callId },
      include: callInclude,
    });
  }

  private broadcast(
    call: { participants: { user_id: string }[] },
    event: string,
    payload: unknown,
  ): void {
    const participantIds = call.participants.map((p) => p.user_id);
    this.chatEventsService.safeBroadcast(() =>
      this.chatEventsService.notifyUsers(participantIds, event, payload),
    );
  }
}
