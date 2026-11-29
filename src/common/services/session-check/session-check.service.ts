import { Injectable, Logger } from '@nestjs/common';

/**
 * P1b (CEO decision 1 condition: "refuse a revoked session or a disabled user at the handshake and on reconnect").
 * Chat stores no OMS session, so on every socket handshake (a reconnect is a new handshake) it asks the OMS api:
 * POST CHAT_SESSION_CHECK_URL {user_id, sid} with `Authorization: Bearer CHAT_SESSION_CHECK_SECRET`, answer
 * 200 {"active": true|false}. The sid is the opaque session hash the api put in the token at login.
 *
 * Fails closed: a token without sid, an inactive answer, a timeout, a non-200 or a bad body all refuse the socket.
 * With no URL configured the check refuses every socket, unless CHAT_SESSION_CHECK=off on a stack that is not
 * production (localhost without the api route). The secret is never logged.
 */
export type SessionCheckResult =
  'active' | 'no_sid' | 'revoked' | 'unavailable' | 'not_configured';

type Fetch = typeof fetch;

export interface SessionCheckConfig {
  url: string;
  secret: string;
  timeoutMs: number;
}

const on = (v: string | undefined) =>
  /^(1|on|true|yes)$/i.test((v ?? '').trim());
const off = (v: string | undefined) =>
  /^(0|off|false|no)$/i.test((v ?? '').trim());

/** null = no check configured. URL must be http(s); the secret at least 32 characters. */
export function sessionCheckConfig(
  env: NodeJS.ProcessEnv = process.env,
): SessionCheckConfig | null {
  const url = (env.CHAT_SESSION_CHECK_URL ?? '').trim();
  const secret = (env.CHAT_SESSION_CHECK_SECRET ?? '').trim();
  if (!url || !/^https?:\/\//i.test(url) || secret.length < 32) return null;
  const t = Number(env.CHAT_SESSION_CHECK_TIMEOUT_MS ?? 3000);
  return {
    url,
    secret,
    timeoutMs: Number.isFinite(t) && t >= 200 && t <= 30_000 ? t : 3000,
  };
}

/** The check may be skipped only by CHAT_SESSION_CHECK=off, and never with NODE_ENV=production. */
export function sessionCheckSkipped(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return off(env.CHAT_SESSION_CHECK) && env.NODE_ENV !== 'production';
}

/**
 * P1b2: seconds between re-checks of open sockets (the backstop to the api's revoke push). Default 120,
 * CHAT_SESSION_RECHECK_SEC within 30..3600; 0 or off turns it off outside production only.
 */
export function sessionRecheckSeconds(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = (env.CHAT_SESSION_RECHECK_SEC ?? '').trim();
  if (off(raw)) return env.NODE_ENV === 'production' ? 120 : 0;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 30 && n <= 3600 ? n : 120;
}

@Injectable()
export class SessionCheckService {
  private readonly logger = new Logger('ChatSessionCheck');
  config: SessionCheckConfig | null = sessionCheckConfig();
  skipped = sessionCheckSkipped();
  fetchImpl: Fetch = (input, init) => fetch(input, init);

  constructor() {
    if (!this.config && this.skipped)
      this.logger.warn(
        'CHAT_SESSION_CHECK=off: sockets are not checked against OMS sessions (dev only)',
      );
    else if (!this.config && !on(process.env.CHAT_SESSION_CHECK_QUIET))
      this.logger.warn(
        'no CHAT_SESSION_CHECK_URL/SECRET: every socket is refused until it is set',
      );
  }

  async check(
    userId: string,
    sid: string | undefined,
  ): Promise<SessionCheckResult> {
    if (!this.config) return this.skipped ? 'active' : 'not_configured';
    if (!sid) return 'no_sid';
    let res: Response;
    try {
      res = await this.fetchImpl(this.config.url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.config.secret}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({ user_id: userId, sid }),
        redirect: 'error',
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });
    } catch (e) {
      this.logger.warn(
        `session check unreachable: ${e instanceof Error ? e.name : 'error'}`,
      );
      return 'unavailable';
    }
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => undefined);
      this.logger.warn(`session check answered ${res.status}`);
      return 'unavailable';
    }
    const body = (await res.json().catch(() => null)) as {
      active?: unknown;
    } | null;
    if (body?.active === true) return 'active';
    if (body?.active === false) return 'revoked';
    return 'unavailable';
  }
}
