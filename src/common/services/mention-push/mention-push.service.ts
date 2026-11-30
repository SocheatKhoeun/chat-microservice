import { Injectable, Logger } from '@nestjs/common';

/**
 * Pb1 (CEO 2026-11-30): a mention wakes a muted group, with a mobile push that carries no message text, only
 * "<name> mentioned you in <group>". Chat does not send pushes itself: it asks the OMS api (which owns the officers'
 * devices and names) at POST v2/internal/chat/mention-push, service to service, with the same secret as the P1b
 * session check. Best effort: a slow or failed push never blocks or fails the send, and is logged by count only.
 *
 * CHAT_MENTION_PUSH_URL unset = no push (the badge and the socket event still work).
 */
export interface MentionPushConfig {
  url: string;
  secret: string;
  timeoutMs: number;
}

export function mentionPushConfig(
  env: NodeJS.ProcessEnv = process.env,
): MentionPushConfig | null {
  const url = (env.CHAT_MENTION_PUSH_URL ?? '').trim();
  const secret = (env.CHAT_SESSION_CHECK_SECRET ?? '').trim();
  if (!url || !/^https?:\/\//i.test(url) || secret.length < 32) return null;
  const t = Number(env.CHAT_MENTION_PUSH_TIMEOUT_MS ?? 3000);
  return {
    url,
    secret,
    timeoutMs: Number.isFinite(t) && t >= 200 && t <= 30_000 ? t : 3000,
  };
}

export interface MentionPush {
  sender_id: string;
  user_ids: string[];
  conversation_hash: string;
  conversation_name: string | null;
}

@Injectable()
export class MentionPushService {
  private readonly logger = new Logger('ChatMentionPush');
  config: MentionPushConfig | null = mentionPushConfig();
  fetchImpl: typeof fetch = (...args: Parameters<typeof fetch>) =>
    fetch(...args);

  /** Resolves once the api answered (or failed); callers do not await it on the send path. */
  async send(push: MentionPush): Promise<'sent' | 'skipped' | 'failed'> {
    if (!this.config || push.user_ids.length === 0) return 'skipped';
    try {
      const res = await this.fetchImpl(this.config.url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.config.secret}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify(push),
        redirect: 'error',
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });
      if (res.ok) return 'sent';
      this.logger.warn(
        `mention push refused: ${res.status} (${push.user_ids.length} users)`,
      );
      return 'failed';
    } catch (e) {
      this.logger.warn(
        `mention push unreachable: ${e instanceof Error ? e.name : 'error'} (${push.user_ids.length} users)`,
      );
      return 'failed';
    }
  }
}
