import { Injectable } from '@nestjs/common';
import { SessionCheckService } from './session-check.service';

/**
 * chat-file-links (PM Yes 2026-12-08): a file address works only while the OMS session it was made in is live. Every open
 * asks SessionCheckService (the socket handshake check), kept 60 s per user + sid so a chat of 20 pictures asks once.
 * A live or an ended answer is kept; an unreachable check refuses and is not kept, so the next open asks again.
 */
export const FILE_SESSION_TTL_MS = 60_000;
const MAX_ENTRIES = 10_000;

@Injectable()
export class FileSessionGate {
  private readonly seen = new Map<string, { at: number; live: boolean }>();

  /** the clock (tests set it) */
  now: () => number = Date.now;

  constructor(private readonly sessionCheck: SessionCheckService) {}

  async live(userId: string, sid: string | null): Promise<boolean> {
    const k = `${userId}\n${sid ?? ''}`;
    const hit = this.seen.get(k);
    const t = this.now();
    if (hit && t - hit.at < FILE_SESSION_TTL_MS) return hit.live;
    const r = await this.sessionCheck.check(userId, sid ?? undefined);
    if (r === 'unavailable') {
      this.seen.delete(k);
      return false;
    }
    const live = r === 'active';
    this.seen.delete(k);
    this.seen.set(k, { at: t, live });
    while (this.seen.size > MAX_ENTRIES)
      this.seen.delete(this.seen.keys().next().value as string);
    return live;
  }

  size(): number {
    return this.seen.size;
  }
}
