import { Injectable, Logger } from '@nestjs/common';

/**
 * Calls C1: a call that rang and was never answered is a missed call for each invitee who did not pick up. Chat does not
 * keep a notification store; it asks the OMS api (which owns the bell) at POST v2/internal/chat/call-missed, service to
 * service, with the P1b session-check secret, the same way as the mention push (Pb1). Only ids, the call type and the
 * time cross: no SDP, no token, no message text. Best effort: a slow or failed post never blocks or fails the call
 * path, and is logged by count only.
 *
 * URL: CHAT_CALL_MISSED_URL, else CHAT_MENTION_PUSH_URL with its last segment "mention-push" swapped for "call-missed"
 * (the api serves both under v2/internal/chat). Neither set = no post.
 */
export interface CallMissedConfig {
  url: string;
  secret: string;
  timeoutMs: number;
}

export function callMissedConfig(
  env: NodeJS.ProcessEnv = process.env,
): CallMissedConfig | null {
  let url = (env.CHAT_CALL_MISSED_URL ?? '').trim();
  if (!url) {
    const mention = (env.CHAT_MENTION_PUSH_URL ?? '').trim();
    if (/\/mention-push\/?$/.test(mention))
      url = mention.replace(/\/mention-push\/?$/, '/call-missed');
  }
  const secret = (env.CHAT_SESSION_CHECK_SECRET ?? '').trim();
  if (!url || !/^https?:\/\//i.test(url) || secret.length < 32) return null;
  const t = Number(env.CHAT_MENTION_PUSH_TIMEOUT_MS ?? 3000);
  return {
    url,
    secret,
    timeoutMs: Number.isFinite(t) && t >= 200 && t <= 30_000 ? t : 3000,
  };
}

export interface CallMissed {
  call_hash: string;
  conversation_hash: string;
  conversation_type: 'direct' | 'group';
  caller_id: string;
  /** the invitees who never answered (never the caller) */
  user_ids: string[];
  type: 'audio' | 'video';
  /** when the call stopped ringing (ISO) */
  at: string;
}

@Injectable()
export class CallMissedService {
  private readonly logger = new Logger('ChatCallMissed');
  config: CallMissedConfig | null = callMissedConfig();
  fetchImpl: typeof fetch = (...args: Parameters<typeof fetch>) =>
    fetch(...args);

  /** Resolves once the api answered (or failed); the call path does not await it. */
  async send(missed: CallMissed): Promise<'sent' | 'skipped' | 'failed'> {
    if (!this.config || missed.user_ids.length === 0) return 'skipped';
    try {
      const res = await this.fetchImpl(this.config.url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.config.secret}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify(missed),
        redirect: 'error',
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });
      if (res.ok) return 'sent';
      this.logger.warn(
        `call missed refused: ${res.status} (${missed.user_ids.length} users)`,
      );
      return 'failed';
    } catch (e) {
      this.logger.warn(
        `call missed unreachable: ${e instanceof Error ? e.name : 'error'} (${missed.user_ids.length} users)`,
      );
      return 'failed';
    }
  }
}
