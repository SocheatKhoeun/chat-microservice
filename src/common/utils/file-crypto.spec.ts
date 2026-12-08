import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  FILE_HEADER_LEN,
  OpenFileStream,
  encryptedSize,
  fileKey,
  parseHeader,
  parseRange,
  sealFile,
  sealedRange,
} from './file-crypto';
import {
  type MessageKeyring,
  unwrapMessageKey,
  wrapMessageKey,
} from './message-keyring';
import {
  chatPublicUrl,
  fileTicketKey,
  signFileTicket,
  verifyFileTicket,
  SERVED_PATH_RE,
} from './file-ticket.util';

// P1d (CEO 2026-11-30): attachments encrypted with the same keyring, streamed in segments, Range-able.

const kr: MessageKeyring = {
  activeId: 'k1',
  keys: new Map([['k1', randomBytes(32)]]),
};
const SEG = 1024;
const collect = async (s: Readable) => {
  const out: Buffer[] = [];
  for await (const c of s) out.push(c as Buffer);
  return Buffer.concat(out);
};
const seal = async (plain: Buffer) => {
  const f = sealFile(plain, kr, SEG);
  const body = await collect(f.body);
  expect(body.length).toBe(f.size);
  return { ...f, stored: body };
};
/** What the download does: header, the sealed range, then the decrypting stream (fed in odd chunk sizes). */
const open = async (
  stored: Buffer,
  wrapped: string,
  size: number,
  range = { start: 0, end: size - 1 },
) => {
  const h = parseHeader(stored.subarray(0, FILE_HEADER_LEN));
  const sr = sealedRange(range, size, h.segment);
  const part = stored.subarray(sr.offset, sr.offset + sr.length);
  const chunks: Buffer[] = [];
  for (let i = 0; i < part.length; i += 777)
    chunks.push(part.subarray(i, i + 777));
  return collect(
    Readable.from(chunks).pipe(
      new OpenFileStream(
        fileKey(wrapped, kr),
        h,
        size,
        sr.first,
        sr.last,
        range,
      ),
    ),
  );
};

describe('sealFile / OpenFileStream', () => {
  it.each([1, SEG - 1, SEG, SEG + 1, 5 * SEG + 17])(
    'round-trips %i bytes',
    async (n) => {
      const plain = randomBytes(n);
      const f = await seal(plain);
      expect(f.size).toBe(encryptedSize(n, SEG));
      // no plaintext run in what is stored: only meaningful from 16 random bytes on (a 1-byte plaintext shows up in
      // ~50 random ciphertext bytes about 1 time in 5, which made this spec flaky: 8 of 21 full runs)
      const probe = n >= 16 ? plain.subarray(0, Math.min(n, 64)) : null;
      expect(probe === null || !f.stored.includes(probe)).toBe(true);
      expect((await open(f.stored, f.wrappedKey, n)).equals(plain)).toBe(true);
    },
  );
  it('serves any range, across segment edges', async () => {
    const plain = randomBytes(5 * SEG + 17);
    const f = await seal(plain);
    for (const [a, b] of [
      [0, 0],
      [SEG - 1, SEG],
      [SEG, 2 * SEG - 1],
      [100, 4000],
      [5 * SEG, 5 * SEG + 16],
      [3, 3],
    ])
      expect(
        (
          await open(f.stored, f.wrappedKey, plain.length, { start: a, end: b })
        ).equals(plain.subarray(a, b + 1)),
      ).toBe(true);
  });
  it('the file key is wrapped as fek: it does not open as a message key, and is per file', async () => {
    const a = await seal(Buffer.from('a'));
    const b = await seal(Buffer.from('a'));
    expect(a.wrappedKey).toMatch(/^k1\.k1\./);
    expect(() => unwrapMessageKey(a.wrappedKey, kr)).toThrow();
    expect(a.stored.equals(b.stored)).toBe(false);
    expect(() => fileKey(wrapMessageKey(randomBytes(32), kr), kr)).toThrow();
    expect(() => fileKey(randomBytes(32).toString('base64'), kr)).toThrow(
      /malformed/,
    );
  });
  it('fails on a flipped byte, a cut tail, swapped segments, extra bytes and a wrong header', async () => {
    const plain = randomBytes(3 * SEG);
    const f = await seal(plain);
    const n = plain.length;
    const flip = Buffer.from(f.stored);
    flip[FILE_HEADER_LEN + 5] ^= 1;
    await expect(open(flip, f.wrappedKey, n)).rejects.toThrow();
    // a whole-segment cut, presented as a shorter file, fails on the last flag
    const cut = f.stored.subarray(0, FILE_HEADER_LEN + 2 * (SEG + 16));
    await expect(open(cut, f.wrappedKey, 2 * SEG)).rejects.toThrow();
    // and a short read of the right size fails as truncated
    const h = parseHeader(f.stored);
    const short = Readable.from([
      f.stored.subarray(FILE_HEADER_LEN, FILE_HEADER_LEN + SEG),
    ]);
    await expect(
      collect(
        short.pipe(
          new OpenFileStream(fileKey(f.wrappedKey, kr), h, n, 0, 2, {
            start: 0,
            end: n - 1,
          }),
        ),
      ),
    ).rejects.toThrow(/truncated/);
    const s = SEG + 16;
    const swapped = Buffer.concat([
      f.stored.subarray(0, FILE_HEADER_LEN),
      f.stored.subarray(FILE_HEADER_LEN + s, FILE_HEADER_LEN + 2 * s),
      f.stored.subarray(FILE_HEADER_LEN, FILE_HEADER_LEN + s),
      f.stored.subarray(FILE_HEADER_LEN + 2 * s),
    ]);
    await expect(open(swapped, f.wrappedKey, n)).rejects.toThrow();
    const extra = Readable.from([
      f.stored.subarray(FILE_HEADER_LEN),
      Buffer.from('x'),
    ]);
    await expect(
      collect(
        extra.pipe(
          new OpenFileStream(fileKey(f.wrappedKey, kr), h, n, 0, 2, {
            start: 0,
            end: n - 1,
          }),
        ),
      ),
    ).rejects.toThrow(/extra/);
    expect(() => parseHeader(Buffer.from('NOPE000000000000'))).toThrow(/MCF1/);
    const otherKr: MessageKeyring = {
      activeId: 'k2',
      keys: new Map([['k2', randomBytes(32)]]),
    };
    expect(() => fileKey(f.wrappedKey, otherKr)).toThrow(/not in the keyring/);
  });
});

describe('parseRange', () => {
  it.each([
    [undefined, null],
    ['bytes=0-9', { start: 0, end: 9 }],
    ['bytes=5-', { start: 5, end: 99 }],
    ['bytes=-10', { start: 90, end: 99 }],
    ['bytes=90-500', { start: 90, end: 99 }],
    ['bytes=100-', 'bad'],
    ['bytes=9-3', 'bad'],
    ['bytes=-0', 'bad'],
    ['bytes=0-1,4-5', 'bad'],
    ['items=0-1', 'bad'],
  ])('%s', (h, want) => expect(parseRange(h, 100)).toEqual(want));
});

describe('file tickets', () => {
  const key = fileTicketKey('service-secret');
  const now = 1_800_000_100; // not on an hour edge
  it('names the viewer, lasts 15-30 min, same within a quarter hour (chat-file-links)', () => {
    const t = signFileTicket(key, 'officer-1', now);
    expect(verifyFileTicket(key, t, now)).toBe('officer-1');
    expect(signFileTicket(key, 'officer-1', now + 10)).toBe(t);
    expect(verifyFileTicket(key, t, now + 900)).toBe('officer-1');
    expect(verifyFileTicket(key, t, now + 31 * 60)).toBeNull();
  });
  it('refuses another key, a changed viewer or expiry, junk', () => {
    const t = signFileTicket(key, 'officer-1', now);
    const [v, s, e, m] = t.split('.');
    expect(verifyFileTicket(fileTicketKey('other'), t, now)).toBeNull();
    expect(
      verifyFileTicket(
        key,
        `${Buffer.from('officer-2').toString('base64url')}.${s}.${e}.${m}`,
        now,
      ),
    ).toBeNull();
    expect(
      verifyFileTicket(
        key,
        `${v}.${s}.${(parseInt(e, 36) + 900).toString(36)}.${m}`,
        now,
      ),
    ).toBeNull();
    for (const bad of [
      '',
      'a.b.c',
      'a.b.c.d',
      null,
      5,
      `${v}.${e}`,
      `${v}.${e}.${m}`,
    ])
      expect(verifyFileTicket(key, bad, now)).toBeNull();
  });
  it('served paths and CHAT_PUBLIC_URL rules', () => {
    expect(SERVED_PATH_RE.test('/images/abc-123.jpg')).toBe(true);
    // t3-stickers S4: stored base64url sticker names may start with "-" or "_" (the krama sticker 404 on local)
    for (const p of [
      '/stickers/-LRalo6CmjUlk_R-VunuFLZ2.webp',
      '/stickers/_abc.png',
    ])
      expect(SERVED_PATH_RE.test(p)).toBe(true);
    for (const p of [
      '/stickers/..',
      '/stickers/.x.webp',
      '/images/../x',
      '/etc/passwd',
      '/images/a/b.jpg',
      'images/a.jpg',
      '/images/.hidden',
    ])
      expect(SERVED_PATH_RE.test(p)).toBe(false);
    expect(
      chatPublicUrl({ CHAT_PUBLIC_URL: 'https://chat.example.org/' }),
    ).toBe('https://chat.example.org');
    expect(chatPublicUrl({ CHAT_PUBLIC_URL: 'http://127.0.0.1:3210' })).toBe(
      'http://127.0.0.1:3210',
    );
    for (const v of [
      '',
      'http://chat.example.org',
      'ftp://x',
      'https://u:p@x.org',
      'https://x.org/?a=1',
      'nope',
    ])
      expect(chatPublicUrl({ CHAT_PUBLIC_URL: v })).toBeNull();
  });
});
