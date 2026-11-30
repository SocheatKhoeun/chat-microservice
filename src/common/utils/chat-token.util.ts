import type { JwtService } from '@nestjs/jwt';
import type { AccessTokenPayload } from '../../modules/auth/login/login.model';

/**
 * P1b (CEO decision 1, 2026-11-29: "OMS api tokens only; check iss/aud/exp"). Every chat access token is signed
 * and verified with a fixed issuer and audience, HS256 only, and must carry an exp. A token that lacks any of them
 * (for example one signed before this change) is refused, so the chat clients log in again through the api.
 *
 * Life: at most CHAT_TOKEN_MAX_TTL_SEC (default 900 s = 15 min), even when the settings row says longer. A disabled
 * officer then keeps a REST token for 15 min at most; sockets are checked against the api on every handshake
 * (session-check.service.ts).
 */
export const CHAT_TOKEN_ISSUER = 'moi-chat';
export const CHAT_TOKEN_AUDIENCE = 'moi-chat-client';
export const CHAT_TOKEN_ALGORITHM = 'HS256';
const DEFAULT_MAX_TTL_SEC = 900;

/** The OMS session reference the api sends: an opaque hash, never the session itself. */
export const SID_RE = /^[A-Za-z0-9_-]{16,128}$/;

/** Token life in seconds: the settings value, capped by CHAT_TOKEN_MAX_TTL_SEC (60..86400, default 900). */
export function tokenTtlSeconds(
  configured: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = Number(env.CHAT_TOKEN_MAX_TTL_SEC);
  const cap =
    Number.isInteger(raw) && raw >= 60 && raw <= 86_400
      ? raw
      : DEFAULT_MAX_TTL_SEC;
  if (!Number.isFinite(configured) || configured <= 0) return 0;
  return Math.min(Math.floor(configured), cap);
}

export function signChatToken(
  jwt: JwtService,
  payload: AccessTokenPayload,
  secret: string,
  expiresIn: number,
): Promise<string> {
  return jwt.signAsync(
    { ...payload },
    {
      secret,
      expiresIn,
      issuer: CHAT_TOKEN_ISSUER,
      audience: CHAT_TOKEN_AUDIENCE,
      algorithm: CHAT_TOKEN_ALGORITHM,
    },
  );
}

/** Verifies signature, iss, aud, alg and exp, and the claim shapes. Throws on any failure. */
export async function verifyChatToken(
  jwt: JwtService,
  token: string,
  secret: string,
): Promise<AccessTokenPayload> {
  const p = await jwt.verifyAsync<
    AccessTokenPayload & { exp?: unknown; iat?: unknown }
  >(token, {
    secret,
    issuer: CHAT_TOKEN_ISSUER,
    audience: CHAT_TOKEN_AUDIENCE,
    algorithms: [CHAT_TOKEN_ALGORITHM],
  });
  if (typeof p.exp !== 'number') throw new Error('token has no exp');
  if (typeof p.sub !== 'string' || !p.sub) throw new Error('token has no sub');
  if (typeof p.client_id !== 'number') throw new Error('token has no client');
  if (p.sid !== undefined && (typeof p.sid !== 'string' || !SID_RE.test(p.sid)))
    throw new Error('token sid is malformed');
  return {
    sub: p.sub,
    client_id: p.client_id,
    ...(p.sid ? { sid: p.sid } : {}),
  };
}
