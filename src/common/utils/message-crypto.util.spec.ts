import { randomBytes } from 'node:crypto';
import {
  decryptMessageContent,
  encryptMessageContent,
} from './message-crypto.util';

describe('message crypto', () => {
  it('round-trips unicode content', () => {
    const encrypted = encryptMessageContent('សួស្តី hello');

    expect(encrypted.message_conent).not.toContain('hello');
    expect(decryptMessageContent(encrypted)).toBe('សួស្តី hello');
  });

  it('keeps an empty string distinct from no content', () => {
    const encrypted = encryptMessageContent('');

    expect(decryptMessageContent(encrypted)).toBe('');
  });

  it('uses a different key and ciphertext for each message', () => {
    const first = encryptMessageContent('same');
    const second = encryptMessageContent('same');

    expect(first.message_conent).not.toBe(second.message_conent);
    expect(first.message_key).not.toBe(second.message_key);
  });

  it('fits the wrapped key in the message_key column', () => {
    expect(encryptMessageContent('x').message_key?.length).toBeLessThanOrEqual(
      255,
    );
  });

  it('stores nothing for empty content', () => {
    expect(encryptMessageContent(undefined)).toEqual({
      message_conent: null,
      message_key: null,
    });
  });

  it('returns null for rows without ciphertext', () => {
    expect(
      decryptMessageContent({ message_conent: null, message_key: null }),
    ).toBeNull();
  });

  it('rejects tampered ciphertext', () => {
    const encrypted = encryptMessageContent('hello');
    const data = Buffer.from(encrypted.message_conent as string, 'base64');
    data[data.length - 1] ^= 1;

    expect(() =>
      decryptMessageContent({
        ...encrypted,
        message_conent: data.toString('base64'),
      }),
    ).toThrow();
  });

  it('cannot decrypt with another message key', () => {
    const encrypted = encryptMessageContent('hello');
    const message_key = randomBytes(32).toString('base64');

    expect(() =>
      decryptMessageContent({ ...encrypted, message_key }),
    ).toThrow();
  });
});
