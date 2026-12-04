import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import {
  KeyringError,
  type MessageKeyring,
} from '../../../common/utils/message-keyring';

/**
 * chat-turn-secret-at-rest (PM 2026-12-05, CEO encrypt-everything rule): the TURN shared secret (settings
 * `turn_secret`) is never kept as plain text. It is sealed like the GIF key (gif-key-seal.ts, e2b497e): AES-256-GCM
 * under chat's key-encryption key, the keyring file named by CHAT_MESSAGE_KEYS_FILE (0600, never in git, never in the
 * DB or a DB backup).
 *
 * Stored `settings.value` (VarChar 255; a secret of up to 150 characters fits):
 *   t1.<keyId>.<base64(iv 12 | tag 16 | ciphertext)>   AAD = "moi-chat-turnsecret-v1|<keyId>"
 * The AAD binds the value to its purpose, so a sealed GIF key or a wrapped message / file key cannot stand in for it.
 * Only time-limited HMAC credentials derived from it ever leave the server (CallsService.getTurnCredentials).
 */
const SEALED_RE = /^t1\.([a-z0-9]{1,16})\.([A-Za-z0-9+/]+={0,2})$/;
const AAD = (keyId: string) => Buffer.from(`moi-chat-turnsecret-v1|${keyId}`);
/** settings.value is VarChar(255) */
export const SETTING_VALUE_MAX = 255;

export const isSealedTurnSecret = (stored: string): boolean =>
  SEALED_RE.test(stored);

export function sealTurnSecret(plain: string, kr: MessageKeyring): string {
  const kek = kr.keys.get(kr.activeId);
  if (!kek) throw new KeyringError('active key is not in the keyring');
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', kek, iv);
  c.setAAD(AAD(kr.activeId));
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return `t1.${kr.activeId}.${Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64')}`;
}

/** The secret from a sealed value. Throws KeyringError (never naming the secret) when it cannot be opened. */
export function openTurnSecret(
  stored: string,
  kr: MessageKeyring | null,
): string {
  const m = SEALED_RE.exec(stored);
  if (!m) throw new KeyringError('turn secret is not sealed');
  const kek = kr?.keys.get(m[1]);
  if (!kek)
    throw new KeyringError(`turn secret key id ${m[1]} is not in the keyring`);
  const data = Buffer.from(m[2], 'base64');
  if (data.length < 29)
    throw new KeyringError('sealed turn secret is malformed');
  const d = createDecipheriv('aes-256-gcm', kek, data.subarray(0, 12));
  d.setAAD(AAD(m[1]));
  d.setAuthTag(data.subarray(12, 28));
  try {
    return Buffer.concat([d.update(data.subarray(28)), d.final()]).toString(
      'utf8',
    );
  } catch {
    throw new KeyringError('sealed turn secret does not open');
  }
}
