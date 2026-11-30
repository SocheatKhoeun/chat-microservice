import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { Logger } from '@nestjs/common';
import type { messages } from '../../../generated/prisma/client';
import {
  messageKeyId,
  messageKeyring,
  unwrapMessageKey,
  wrapMessageKey,
} from './message-keyring';

type EncryptedMessage = Pick<messages, 'message_conent' | 'message_key'>;

// Output is base64 of iv (12 bytes) + auth tag (16 bytes) + ciphertext.
function encrypt(plain: Buffer, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);

  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString(
    'base64',
  );
}

function decrypt(encoded: string, key: Buffer): Buffer {
  const data = Buffer.from(encoded, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
  decipher.setAuthTag(data.subarray(12, 28));

  return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]);
}

export function encryptMessageContent(
  content: string | null | undefined,
): EncryptedMessage {
  if (content == null) return { message_conent: null, message_key: null };

  const messageKey = randomBytes(32);
  // P1c: the message key is stored wrapped by the off-DB keyring when one is configured
  const keyring = messageKeyring();

  return {
    message_conent: encrypt(Buffer.from(content), messageKey),
    message_key: keyring
      ? wrapMessageKey(messageKey, keyring)
      : messageKey.toString('base64'),
  };
}

const warnedKeyIds = new Set<string>();

export function decryptMessageContent(
  message: EncryptedMessage,
): string | null {
  if (message.message_conent == null || !message.message_key) return null;

  let messageKey: Buffer;
  try {
    messageKey = unwrapMessageKey(message.message_key, messageKeyring());
  } catch (e) {
    // P1c: a key id missing from the keyring (or a damaged wrapped key) hides that message's text instead of
    // failing the whole list; logged once per key id, never a key value
    const id = messageKeyId(message.message_key) ?? 'legacy';
    if (!warnedKeyIds.has(id)) {
      warnedKeyIds.add(id);
      new Logger('MessageKeys').error(
        JSON.stringify({
          event: 'chat.message_key.unreadable',
          keyId: id,
          reason: e instanceof Error ? e.message : 'error',
        }),
      );
    }
    return null;
  }

  return decrypt(message.message_conent, messageKey).toString();
}
