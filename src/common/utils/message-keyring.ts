import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { type Stats, readFileSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';

/**
 * P1c (CEO decision 2, 2026-11-29: "key id per message; localhost generated key (0600); backup/escrow plan before
 * vox; prod key CEO only").
 *
 * Every message is still encrypted with its own random 256-bit key (AES-256-GCM, message-crypto.util.ts). Before
 * P1c that key was stored as-is next to the ciphertext, so a copy of the database opened every message. Now the
 * message key is WRAPPED with a key-encryption key (KEK) that never enters the database: it is read from a 0600
 * keyring file named by CHAT_MESSAGE_KEYS_FILE.
 *
 * Stored `message_key` (the same VarChar(255) column, no schema change):
 *   k1.<keyId>.<base64(iv 12 | tag 16 | wrapped key 32)>   AAD = "moi-chat-dek-v1|<keyId>"
 * A legacy value (plain base64 of the 32-byte key) still decrypts, and `rewrap-message-keys` moves old rows to the
 * active KEK without touching the ciphertext.
 *
 * Keyring file (JSON, owner-only 0600, never in git, never in a DB backup):
 *   { "active": "<keyId>", "keys": { "<keyId>": "<base64 of 32 bytes>", ... } }
 * Rotation (CEO 2026-11-30: every 90 days, and at once on a suspected leak or when someone with key access leaves)
 * = add a key, make it active, restart, run the rewrap, then mark the old id retired. A retired key stays in the
 * keyring as decrypt-only; no key is ever deleted by the tool (a re-encrypt row approved by the CEO comes first).
 * Key values are never logged; logs name key ids only.
 */
export const KEY_ID_RE = /^[a-z0-9]{1,16}$/;
const WRAPPED_RE = /^k1\.([a-z0-9]{1,16})\.([A-Za-z0-9+/]+={0,2})$/;
/** What a wrapped key protects: a message's text (dek) or a stored file (fek, P1d). Bound into the wrap. */
export type WrapPurpose = 'dek' | 'fek';
const AAD = (keyId: string, purpose: WrapPurpose = 'dek') =>
  Buffer.from(`moi-chat-${purpose}-v1|${keyId}`);

export interface KeyMeta {
  /** ISO time the key was made */
  created?: string;
  /** ISO time it was retired: decrypt-only from then on, never active again */
  retired?: string;
}

export interface MessageKeyring {
  activeId: string;
  keys: ReadonlyMap<string, Buffer>;
  meta?: ReadonlyMap<string, KeyMeta>;
}

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

export class KeyringError extends Error {}

/** Parses and checks a keyring document. Throws KeyringError naming the problem (never a key value). */
export function parseKeyring(raw: string): MessageKeyring {
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    throw new KeyringError('keyring is not JSON');
  }
  const d = doc as { active?: unknown; keys?: unknown; meta?: unknown };
  if (!d || typeof d !== 'object' || typeof d.keys !== 'object' || !d.keys)
    throw new KeyringError('keyring has no keys');
  const keys = new Map<string, Buffer>();
  for (const [id, v] of Object.entries(d.keys as Record<string, unknown>)) {
    if (!KEY_ID_RE.test(id))
      throw new KeyringError(`bad key id "${id.slice(0, 20)}"`);
    const b =
      typeof v === 'string' ? Buffer.from(v, 'base64') : Buffer.alloc(0);
    if (b.length !== 32 || typeof v !== 'string' || b.toString('base64') !== v)
      throw new KeyringError(`key ${id} is not 32 bytes of base64`);
    keys.set(id, b);
  }
  if (typeof d.active !== 'string' || !keys.has(d.active))
    throw new KeyringError('active key id is not in the keyring');
  const meta = new Map<string, KeyMeta>();
  if (d.meta !== undefined) {
    if (!d.meta || typeof d.meta !== 'object')
      throw new KeyringError('keyring meta is malformed');
    for (const [id, v] of Object.entries(d.meta as Record<string, unknown>)) {
      if (!keys.has(id))
        throw new KeyringError(`meta for unknown key ${id.slice(0, 20)}`);
      const m = (v ?? {}) as Record<string, unknown>;
      const out: KeyMeta = {};
      for (const f of ['created', 'retired'] as const) {
        if (m[f] === undefined) continue;
        if (typeof m[f] !== 'string' || !ISO_RE.test(m[f]))
          throw new KeyringError(`key ${id} ${f} is not an ISO time`);
        out[f] = m[f];
      }
      meta.set(id, out);
    }
  }
  if (meta.get(d.active)?.retired)
    throw new KeyringError(`active key ${d.active} is retired`);
  return { activeId: d.active, keys, meta };
}

/** Reads CHAT_MESSAGE_KEYS_FILE: an absolute path to a regular file of this process's user, mode 0600 or 0400. */
export function loadKeyringFile(path: string): MessageKeyring {
  if (!isAbsolute(path))
    throw new KeyringError('CHAT_MESSAGE_KEYS_FILE must be absolute');
  let st: Stats;
  try {
    st = statSync(path);
  } catch {
    throw new KeyringError('keyring file not found');
  }
  if (!st.isFile()) throw new KeyringError('keyring is not a regular file');
  if ((st.mode & 0o077) !== 0)
    throw new KeyringError(
      'keyring file must be 0600 (no group or other access)',
    );
  if (typeof process.getuid === 'function' && st.uid !== process.getuid())
    throw new KeyringError('keyring file is not owned by this user');
  return parseKeyring(readFileSync(path, 'utf8'));
}

let current: MessageKeyring | null | undefined;

/**
 * The process keyring, loaded once. No CHAT_MESSAGE_KEYS_FILE = null (legacy: message keys stored unwrapped, with
 * a warning at boot). A file that is set but bad throws, so chat refuses to start rather than write unwrapped keys
 * it was told to wrap.
 */
export function messageKeyring(
  env: NodeJS.ProcessEnv = process.env,
): MessageKeyring | null {
  if (current !== undefined) return current;
  const path = (env.CHAT_MESSAGE_KEYS_FILE ?? '').trim();
  current = path ? loadKeyringFile(path) : null;
  return current;
}

/** Tests only. */
export function setMessageKeyringForTest(k: MessageKeyring | null | undefined) {
  current = k;
}

export function wrapMessageKey(
  dek: Buffer,
  kr: MessageKeyring,
  purpose: WrapPurpose = 'dek',
): string {
  const kek = kr.keys.get(kr.activeId)!;
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', kek, iv);
  c.setAAD(AAD(kr.activeId, purpose));
  const wrapped = Buffer.concat([c.update(dek), c.final()]);
  return `k1.${kr.activeId}.${Buffer.concat([iv, c.getAuthTag(), wrapped]).toString('base64')}`;
}

/** The key id a stored message_key was wrapped with; null for a legacy (unwrapped) value. */
export function messageKeyId(stored: string): string | null {
  return WRAPPED_RE.exec(stored)?.[1] ?? null;
}

/**
 * The 32-byte message key from a stored value. A wrapped value needs its key id in the keyring and an intact tag;
 * anything else throws (the caller decides what a reader sees).
 */
export function unwrapMessageKey(
  stored: string,
  kr: MessageKeyring | null,
  purpose: WrapPurpose = 'dek',
): Buffer {
  const m = WRAPPED_RE.exec(stored);
  if (!m) {
    const b = Buffer.from(stored, 'base64');
    if (b.length !== 32) throw new KeyringError('message key is malformed');
    return b;
  }
  const kek = kr?.keys.get(m[1]);
  if (!kek)
    throw new KeyringError(`message key id ${m[1]} is not in the keyring`);
  const data = Buffer.from(m[2], 'base64');
  if (data.length !== 60)
    throw new KeyringError('wrapped message key is malformed');
  const d = createDecipheriv('aes-256-gcm', kek, data.subarray(0, 12));
  d.setAAD(AAD(m[1], purpose));
  d.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([d.update(data.subarray(28)), d.final()]);
}

/**
 * Boot check (main.ts): loads the keyring so a bad file stops chat before it serves. CHAT_MESSAGE_KEYS_REQUIRED=on
 * also refuses to start without one (turned on per host once its key is escrowed; see the P1c escrow plan).
 * Returns what the boot log prints: the mode and the active key id, never a key.
 */
export function checkMessageKeyringAtBoot(
  env: NodeJS.ProcessEnv = process.env,
): {
  mode: 'wrapped' | 'legacy';
  activeId: string | null;
  keyIds: string[];
  rotationDue?: boolean;
} {
  const kr = messageKeyring(env);
  if (
    !kr &&
    /^(1|on|true|yes)$/i.test((env.CHAT_MESSAGE_KEYS_REQUIRED ?? '').trim())
  )
    throw new KeyringError(
      'CHAT_MESSAGE_KEYS_REQUIRED is on but CHAT_MESSAGE_KEYS_FILE is not set',
    );
  return kr
    ? {
        mode: 'wrapped',
        activeId: kr.activeId,
        keyIds: [...kr.keys.keys()],
        rotationDue: (activeKeyAgeDays(kr) ?? 0) >= rotateDays(env),
      }
    : { mode: 'legacy', activeId: null, keyIds: [] };
}

/** Days since the active key was made; null when its creation time is not recorded. */
export function activeKeyAgeDays(
  kr: MessageKeyring,
  now = Date.now(),
): number | null {
  const c = kr.meta?.get(kr.activeId)?.created;
  return c ? Math.floor((now - Date.parse(c)) / 86_400_000) : null;
}

/** Rotation period in days: CHAT_MESSAGE_KEY_ROTATE_DAYS (7..3650), default 90 (CEO 2026-11-30). */
export function rotateDays(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.CHAT_MESSAGE_KEY_ROTATE_DAYS);
  return Number.isInteger(n) && n >= 7 && n <= 3650 ? n : 90;
}
