import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { messages } from '../../../generated/prisma/client';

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

  return {
    message_conent: encrypt(Buffer.from(content), messageKey),
    message_key: messageKey.toString('base64'),
  };
}

export function decryptMessageContent(
  message: EncryptedMessage,
): string | null {
  if (message.message_conent == null || !message.message_key) return null;

  const messageKey = Buffer.from(message.message_key, 'base64');

  return decrypt(message.message_conent, messageKey).toString();
}
