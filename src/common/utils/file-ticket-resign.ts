import { TICKET_RE } from './file-ticket.util';

/**
 * chat-file-links F1 + F2 (H's review 2026-12-08): a socket push is built once, with addresses signed for whoever
 * caused it (the sender, or nobody when the timer sends a scheduled message), and goes to every member. Before it
 * leaves, each socket gets a copy whose file addresses carry that socket's own ticket (its user and OMS session), so
 * a member's pictures never depend on the sender's session and never open with the sender's rights.
 *
 * Only the fields that hold file addresses are touched (typed text such as `content` or a caption stays exactly as it
 * was), only addresses of this chat (`prefix` = <CHAT_PUBLIC_URL>/api/v1/attachments/f/), and only a well-formed
 * ticket is replaced. The payload itself is never changed: a copy is returned.
 */
export const FILE_URL_KEYS: ReadonlySet<string> = new Set([
  'file_url',
  'thumb_url',
  'avatar_url',
  'url',
]);
const MAX_DEPTH = 24;

export function hasFileUrl(payload: unknown, prefix: string): boolean {
  try {
    return JSON.stringify(payload ?? null).includes(prefix);
  } catch {
    return false;
  }
}

function resignOne(value: string, prefix: string, ticket: string): string {
  if (!value.startsWith(prefix)) return value;
  const rest = value.slice(prefix.length);
  const cut = rest.indexOf('/');
  if (cut <= 0 || !TICKET_RE.test(rest.slice(0, cut))) return value;
  return prefix + ticket + rest.slice(cut);
}

export function resignFileUrls(
  value: unknown,
  prefix: string,
  ticket: string,
  key?: string,
  depth = 0,
): unknown {
  if (typeof value === 'string')
    return key !== undefined && FILE_URL_KEYS.has(key)
      ? resignOne(value, prefix, ticket)
      : value;
  if (value === null || typeof value !== 'object' || depth > MAX_DEPTH)
    return value;
  if (Array.isArray(value))
    return value.map((v) => resignFileUrls(v, prefix, ticket, key, depth + 1));
  if (value instanceof Date || Buffer.isBuffer(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value))
    out[k] = resignFileUrls(v, prefix, ticket, k, depth + 1);
  return out;
}
