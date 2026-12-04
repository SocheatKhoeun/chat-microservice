import { Injectable, Logger } from '@nestjs/common';
import type { Server } from 'socket.io';

export function conversationRoom(conversationHash: string): string {
  return `conversation:${conversationHash}`;
}

/** The socket exception every ended OMS session gets (handshake refusal, revoke push, re-check). */
export const SESSION_ENDED_EVENT = {
  code: 'SESSION_ENDED',
  message:
    'Your session has ended. Please sign in again.||វគ្គរបស់អ្នកបានបញ្ចប់។ សូមចូលម្ដងទៀត។',
} as const;

export function userRoom(userId: string): string {
  return `user:${userId}`;
}

/**
 * chat-join-gap (PM 2026-12-02): a socket is accepted at once and joins its user room only after authenticate()
 * (token, user, the OMS session check, ...): 0.6-2.8 s on a busy localhost. A message:new pushed in that window
 * never reached it. Each message:new push gets a sequence number and stays here for JOIN_REPLAY_MS (at most
 * JOIN_REPLAY_MAX); the gateway reads the sequence at accept and again when the socket is in its room, and sends
 * that socket the pushes in between that named its user. A push after the join reaches it live, one before the
 * accept is in the REST history: each message once. Pushes are recorded in this process only, which is complete
 * while chat runs one instance with the in-memory adapter (an async adapter would need the join to finish first).
 * CHAT_JOIN_REPLAY=off turns it off.
 */
export const JOIN_REPLAY_MS = 60_000;
export const JOIN_REPLAY_MAX = 2000;
/** At most this many replayed messages per socket (the oldest are left to the REST history). */
export const JOIN_REPLAY_PER_SOCKET = 200;

export function joinReplayOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return !['0', 'off', 'false', 'no'].includes(
    String(env.CHAT_JOIN_REPLAY ?? '')
      .trim()
      .toLowerCase(),
  );
}

type RecentPush = {
  seq: number;
  at: number;
  memberIds: ReadonlySet<string>;
  payload: unknown;
};

@Injectable()
export class ChatEventsService {
  /** chat-join-gap: recent message:new pushes, oldest first, and the last sequence number given out. */
  private readonly recentNew: RecentPush[] = [];
  private lastSeq = 0;

  /** The sequence number of the latest message:new push (0 before any). */
  pushSeq(): number {
    return this.lastSeq;
  }

  /** Keeps a message:new push for the join replay (bounded by age and count). */
  private recordNew(memberIds: string[], payload: unknown, now = Date.now()) {
    this.recentNew.push({
      seq: ++this.lastSeq,
      at: now,
      memberIds: new Set(memberIds),
      payload,
    });
    let drop = 0;
    while (
      drop < this.recentNew.length &&
      (this.recentNew.length - drop > JOIN_REPLAY_MAX ||
        now - this.recentNew[drop].at > JOIN_REPLAY_MS)
    )
      drop++;
    if (drop) this.recentNew.splice(0, drop);
  }

  /**
   * chat-join-gap: the message:new payloads pushed after `afterSeq` up to `uptoSeq` (inclusive) to `userId`'s room,
   * oldest first, at most JOIN_REPLAY_PER_SOCKET (the newest kept).
   */
  missedNew(userId: string, afterSeq: number, uptoSeq: number): unknown[] {
    const out: unknown[] = [];
    for (const p of this.recentNew)
      if (p.seq > afterSeq && p.seq <= uptoSeq && p.memberIds.has(userId))
        out.push(p.payload);
    return out.slice(-JOIN_REPLAY_PER_SOCKET);
  }

  private readonly logger = new Logger(ChatEventsService.name);
  private server: Server | null = null;
  /** Run after a revoke push ended a user's sockets (calls C0: end their calls, so P2P media stops too). */
  private readonly sessionEndedHooks: ((userId: string) => Promise<void>)[] =
    [];

  onSessionEnded(hook: (userId: string) => Promise<void>): void {
    this.sessionEndedHooks.push(hook);
  }

  /** Best-effort: a failing hook is logged, never thrown into the revoke route. */
  async runSessionEnded(userId: string): Promise<void> {
    for (const hook of this.sessionEndedHooks)
      try {
        await hook(userId);
      } catch (error) {
        this.logger.warn(
          `session-ended hook failed for ${userId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
  }

  setServer(server: Server): void {
    this.server = server;
  }

  /**
   * P1b2: close the sockets of an ended OMS session (every instance, through the adapter). Only sockets of this
   * user signed in through `clientId`; with `sid`, only those whose token carried it. Each gets SESSION_ENDED first.
   */
  async endSessions(
    userId: string,
    clientId: number,
    sid?: string,
  ): Promise<number> {
    if (!this.server) return 0;
    const sockets = await this.server.in(userRoom(userId)).fetchSockets();
    let ended = 0;
    for (const s of sockets) {
      const d = s.data as {
        user?: { oauth_client_id?: number | null };
        sid?: string;
      };
      if (d.user?.oauth_client_id !== clientId) continue;
      if (sid && d.sid !== sid) continue;
      s.emit('exception', SESSION_ENDED_EVENT);
      s.disconnect(true);
      ended++;
    }
    if (ended) {
      this.logger.log(
        JSON.stringify({ event: 'chat.socket.revoked', user: userId, ended }),
      );
      await this.runSessionEnded(userId);
    }
    return ended;
  }

  notifyUser(userId: string, event: string, payload: unknown): void {
    this.server?.to(userRoom(userId)).emit(event, payload);
  }

  notifyUsers(userIds: string[], event: string, payload: unknown): void {
    if (userIds.length === 0) return;
    this.server?.to(userIds.map(userRoom)).emit(event, payload);
  }

  /**
   * Broadcasts to everyone currently in the conversation room, plus every member's
   * personal room — so a member who hasn't opened this conversation on this device
   * (and therefore never joined the room) still receives the event.
   */
  broadcastToConversation(
    conversationHash: string,
    memberIds: string[],
    event: string,
    payload: unknown,
  ): void {
    if (event === 'message:new' && joinReplayOn())
      this.recordNew(memberIds, payload);
    this.server
      ?.to([conversationRoom(conversationHash), ...memberIds.map(userRoom)])
      .emit(event, payload);
  }

  /**
   * sec P3 #2: a member who leaves or is removed stops hearing the conversation at once. Every socket of that user
   * (on any instance, through the adapter) leaves the conversation room it joined; events to the user's own room
   * (member:removed) still reach them.
   */
  leaveConversationRoom(conversationHash: string, userId: string): void {
    this.server
      ?.in(userRoom(userId))
      .socketsLeave(conversationRoom(conversationHash));
  }

  /**
   * A broadcast failure must never fail an otherwise-successful request — the
   * write already happened; the socket push is best-effort. Shared by every
   * service that broadcasts after a REST/WS mutation, so failure handling
   * (logging today, maybe metrics later) lives in exactly one place.
   */
  safeBroadcast(fn: () => void): void {
    try {
      fn();
    } catch (error) {
      this.logger.warn(
        `Broadcast failed: ${error instanceof Error ? error.message : error}`,
      );
    }
  }
}
