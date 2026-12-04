import { Injectable, Logger } from '@nestjs/common';

/**
 * messages-tg-t3-stickers: chat has no roles or organizations; the OMS api answers who a chat user is for stickers
 * (POST /v2/internal/chat/sticker-role, the P1b shared secret):
 *   org_id          the officer's organization (its packs are theirs to use); null = none
 *   platform_admin  manages the OMS packs
 *   org_admin       manages org_id's packs
 * Each answer is kept 60 s (STICKER_ROLE_TTL_MS). Fails closed: unreachable, a non-200 or a bad body = null (not
 * kept), and callers then allow OMS packs only and refuse every admin action. The org never comes from a client.
 */
export interface StickerRole {
  org_id: string | null;
  platform_admin: boolean;
  org_admin: boolean;
}

export interface StickerRoleConfig {
  url: string;
  secret: string;
  timeoutMs: number;
}

export const STICKER_ROLE_TTL_MS = 60_000;
/** users kept before the oldest answers are dropped (bounds memory) */
export const STICKER_ROLE_CACHE_MAX = 5_000;

const ORG_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** CHAT_STICKER_ROLE_URL, or the session-check URL's sibling (same api, same secret); null = not configured. */
export function stickerRoleConfig(
  env: NodeJS.ProcessEnv = process.env,
): StickerRoleConfig | null {
  const own = (env.CHAT_STICKER_ROLE_URL ?? '').trim();
  const check = (env.CHAT_SESSION_CHECK_URL ?? '').trim();
  const url =
    own ||
    (/\/session-check$/.test(check)
      ? check.replace(/\/session-check$/, '/sticker-role')
      : '');
  const secret = (env.CHAT_SESSION_CHECK_SECRET ?? '').trim();
  if (!url || !/^https?:\/\//i.test(url) || secret.length < 32) return null;
  const t = Number(env.CHAT_SESSION_CHECK_TIMEOUT_MS ?? 3000);
  return {
    url,
    secret,
    timeoutMs: Number.isFinite(t) && t >= 200 && t <= 30_000 ? t : 3000,
  };
}

/** The api's answer, only when its shape is exactly right. */
export function parseStickerRole(body: unknown): StickerRole | null {
  if (!body || typeof body !== 'object') return null;
  const b = body as Record<string, unknown>;
  const org =
    b.org_id === null
      ? null
      : typeof b.org_id === 'string' && ORG_ID_RE.test(b.org_id)
        ? b.org_id
        : undefined;
  if (
    org === undefined ||
    typeof b.platform_admin !== 'boolean' ||
    typeof b.org_admin !== 'boolean'
  )
    return null;
  // an org admin always has that org
  return {
    org_id: org,
    platform_admin: b.platform_admin,
    org_admin: b.org_admin && !!org,
  };
}

type Fetch = typeof fetch;

@Injectable()
export class StickerRoleService {
  private readonly logger = new Logger('ChatStickerRole');
  config: StickerRoleConfig | null = stickerRoleConfig();
  fetchImpl: Fetch = (input, init) => fetch(input, init);
  now = () => Date.now();
  private readonly cache = new Map<string, { at: number; role: StickerRole }>();
  private readonly inflight = new Map<string, Promise<StickerRole | null>>();

  /** This user's sticker role; null = unknown right now (fail closed). */
  async get(userId: string): Promise<StickerRole | null> {
    const hit = this.cache.get(userId);
    if (hit && this.now() - hit.at < STICKER_ROLE_TTL_MS) return hit.role;
    const running = this.inflight.get(userId);
    if (running) return running;
    const p = this.ask(userId).finally(() => this.inflight.delete(userId));
    this.inflight.set(userId, p);
    return p;
  }

  private async ask(userId: string): Promise<StickerRole | null> {
    if (!this.config) return null;
    let res: Response;
    try {
      res = await this.fetchImpl(this.config.url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.config.secret}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({ user_id: userId }),
        redirect: 'error',
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });
    } catch (e) {
      this.logger.warn(
        `sticker role unreachable: ${e instanceof Error ? e.name : 'error'}`,
      );
      return null;
    }
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => undefined);
      this.logger.warn(`sticker role answered ${res.status}`);
      return null;
    }
    const role = parseStickerRole(await res.json().catch(() => null));
    if (!role) {
      this.logger.warn('sticker role: bad answer');
      return null;
    }
    if (this.cache.size >= STICKER_ROLE_CACHE_MAX) {
      const now = this.now();
      for (const [k, v] of this.cache)
        if (now - v.at >= STICKER_ROLE_TTL_MS) this.cache.delete(k);
      for (const k of this.cache.keys()) {
        if (this.cache.size < STICKER_ROLE_CACHE_MAX) break;
        this.cache.delete(k);
      }
    }
    this.cache.set(userId, { at: this.now(), role });
    return role;
  }
}
