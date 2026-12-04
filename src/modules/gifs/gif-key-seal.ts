import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import {
  KeyringError,
  type MessageKeyring,
} from '../../common/utils/message-keyring';

/**
 * messages-telegram P3 T2 (PM 2026-12-05, CEO encrypt-everything rule): the GIF provider key is never stored as
 * plain text. It is sealed with AES-256-GCM under chat's key-encryption key: the keyring file named by
 * CHAT_MESSAGE_KEYS_FILE (0600, never in git, never in the DB or a DB backup), the same KEK that wraps message keys.
 *
 * Stored `settings.value` for gif_api_key (VarChar 255; a 128-character key seals to about 230 characters):
 *   g1.<keyId>.<base64(iv 12 | tag 16 | ciphertext)>   AAD = "moi-chat-gifkey-v1|<keyId>"
 * The AAD binds the value to its purpose, so a wrapped message or file key cannot stand in for it and the other way
 * round. A row that is not sealed (plain text) is never used.
 */
const SEALED_RE = /^g1\.([a-z0-9]{1,16})\.([A-Za-z0-9+/]+={0,2})$/;
const AAD = (keyId: string) => Buffer.from(`moi-chat-gifkey-v1|${keyId}`);

export const isSealedGifKey = (stored: string): boolean =>
  SEALED_RE.test(stored);

export function sealGifKey(plain: string, kr: MessageKeyring): string {
  const kek = kr.keys.get(kr.activeId);
  if (!kek) throw new KeyringError('active key is not in the keyring');
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', kek, iv);
  c.setAAD(AAD(kr.activeId));
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return `g1.${kr.activeId}.${Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64')}`;
}

/** The key from a sealed value. Throws KeyringError (never naming the key) when it cannot be opened. */
export function openGifKey(stored: string, kr: MessageKeyring | null): string {
  const m = SEALED_RE.exec(stored);
  if (!m) throw new KeyringError('gif key is not sealed');
  const kek = kr?.keys.get(m[1]);
  if (!kek) throw new KeyringError(`gif key id ${m[1]} is not in the keyring`);
  const data = Buffer.from(m[2], 'base64');
  if (data.length < 29) throw new KeyringError('sealed gif key is malformed');
  const d = createDecipheriv('aes-256-gcm', kek, data.subarray(0, 12));
  d.setAAD(AAD(m[1]));
  d.setAuthTag(data.subarray(12, 28));
  try {
    return Buffer.concat([d.update(data.subarray(28)), d.final()]).toString(
      'utf8',
    );
  } catch {
    throw new KeyringError('sealed gif key does not open');
  }
}
