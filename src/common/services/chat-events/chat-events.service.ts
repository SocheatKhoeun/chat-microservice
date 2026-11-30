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

@Injectable()
export class ChatEventsService {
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
    this.server
      ?.to([conversationRoom(conversationHash), ...memberIds.map(userRoom)])
      .emit(event, payload);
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
