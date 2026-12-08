import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';

/**
 * P1d: stored files are no longer read from the public bucket. Each file_url a client gets is
 *   <CHAT_PUBLIC_URL>/api/v1/attachments/f/<ticket><storage path>
 * where the ticket names the viewer it was made for and when it ends, signed with a key derived from the service
 * secret. It works in an <img>/<video> tag (no Authorization header), and on every open chat still checks that this
 * viewer may see that file now (member of a conversation that holds it, or its own fresh upload).
 *
 * chat-file-links (PM Yes 2026-12-08): the ticket also names the OMS session (the token's sid) inside the HMAC, and every
 * open asks the session check whether that session is still live (60 s per sid, file-session-gate.ts), so an address
 * stops at most a minute after its owner signs out. Windows are 15 min.
 *
 * Ticket = base64url(viewer id) "." sid (or "-" = none) "." expiry (base36 seconds) "." 22-char base64url HMAC. The
 * expiry is rounded up to the next quarter hour plus one, so a list fetched twice in 15 min gives the same URLs (client
 * caches keep working) and a leaked URL works for 30 min at most. The older form (no sid part) no longer opens.
 */
export const TICKET_RE =
  /^([A-Za-z0-9_-]{1,344})\.(-|[A-Za-z0-9_-]{16,128})\.([0-9a-z]{6,10})\.([A-Za-z0-9_-]{22})$/;
/** The OMS session reference (the same rule as chat-token.util SID_RE). */
const SID_PART_RE = /^[A-Za-z0-9_-]{16,128}$/;
const WINDOW = 15 * 60;

export function fileTicketKey(serviceSecret: string): Buffer {
  if (!serviceSecret) throw new Error('no service secret for file tickets');
  return Buffer.from(
    hkdfSync('sha256', serviceSecret, 'moi-chat', 'chat-file-ticket-v1', 32),
  );
}

const mac = (key: Buffer, viewer: string, sid: string, exp: string) =>
  createHmac('sha256', key)
    .update(['v2', viewer, sid, exp].join('\n'))
    .digest()
    .subarray(0, 16)
    .toString('base64url');

export function signFileTicket(
  key: Buffer,
  viewerId: string,
  nowSec = Math.floor(Date.now() / 1000),
  sid?: string | null,
): string {
  if (!viewerId || viewerId.length > 255) throw new Error('bad viewer');
  if (sid && !SID_PART_RE.test(sid)) throw new Error('bad sid');
  const s = sid || '-';
  const exp = ((Math.ceil(nowSec / WINDOW) + 1) * WINDOW).toString(36);
  return `${Buffer.from(viewerId).toString('base64url')}.${s}.${exp}.${mac(key, viewerId, s, exp)}`;
}

export type FileTicket = { viewer: string; sid: string | null };

/** The viewer and session of a valid, unexpired ticket; null otherwise. */
export function readFileTicket(
  key: Buffer,
  ticket: unknown,
  nowSec = Math.floor(Date.now() / 1000),
): FileTicket | null {
  if (typeof ticket !== 'string') return null;
  const m = TICKET_RE.exec(ticket);
  if (!m) return null;
  const viewer = Buffer.from(m[1], 'base64url').toString('utf8');
  if (!viewer || Buffer.from(viewer).toString('base64url') !== m[1])
    return null;
  const want = Buffer.from(mac(key, viewer, m[2], m[3]));
  const got = Buffer.from(m[4]);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  if (parseInt(m[3], 36) < nowSec) return null;
  return { viewer, sid: m[2] === '-' ? null : m[2] };
}

/** The viewer id of a valid, unexpired ticket; null otherwise. */
export function verifyFileTicket(
  key: Buffer,
  ticket: unknown,
  nowSec = Math.floor(Date.now() / 1000),
): string | null {
  return readFileTicket(key, ticket, nowSec)?.viewer ?? null;
}

/** Storage paths chat serves: the P0c signed upload paths and the older plain ones, one folder deep; T3 stickers.
 * A name may start with "-" or "_" (T3 S1 stored base64url sticker names, about 1 in 32 of them starts so), never with
 * "." (no hidden or ".." names); "/" never appears inside a name. */
export const SERVED_PATH_RE =
  /^\/(images|video|audio|files|stickers)\/[A-Za-z0-9_-][A-Za-z0-9._-]{0,199}$/;

/** CHAT_PUBLIC_URL: the https (or localhost http) origin clients reach chat on; null = files keep the bucket URL. */
export function chatPublicUrl(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const v = (env.CHAT_PUBLIC_URL ?? '').trim().replace(/\/+$/, '');
  if (!v) return null;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return null;
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local))
    return null;
  if (u.search || u.hash || u.username || u.password) return null;
  return v;
}
