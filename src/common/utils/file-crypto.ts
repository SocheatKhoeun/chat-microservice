import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { Readable, Transform, type TransformCallback } from 'node:stream';
import {
  KeyringError,
  type MessageKeyring,
  messageKeyId,
  unwrapMessageKey,
  wrapMessageKey,
} from './message-keyring';

/**
 * P1d (CEO 2026-11-30: "encrypt attachments with the same envelope/keyring, thumbnails and previews too; stream the
 * encryption, so big files don't load into memory").
 *
 * Every stored file gets its own random 256-bit file key, wrapped by the active keyring key exactly like a message key
 * (purpose "fek", so a file key can never be passed off as a message key). The wrapped key travels in the object's
 * own metadata, so there is no schema change.
 *
 * Object body (format MCF1), built and read one segment at a time:
 *   header 16 bytes  = "MCF1" | uint32 BE segment size | 8 random nonce-prefix bytes
 *   segment i        = AES-256-GCM(file key, iv = prefix | uint32 BE i, aad = header | uint32 BE i | last flag)
 *                      ciphertext (segment size bytes, the last one shorter) + 16-byte tag
 * The last flag stops a truncated object from decrypting as a shorter file; the index in the iv and aad stops
 * segments from being swapped. Segments let a Range request (video seeking) decrypt only the part it needs.
 */
export const FILE_MAGIC = Buffer.from('MCF1');
export const FILE_HEADER_LEN = 16;
export const FILE_TAG_LEN = 16;
export const DEFAULT_SEGMENT = 64 * 1024;

/** Object metadata names (S3 user metadata, x-amz-meta-*). Values: key ids and numbers only. */
export const META_KEY = 'chat-fek';
export const META_SIZE = 'chat-size';
export const META_MIME = 'chat-type';
export const META_DISPOSITION = 'chat-disposition';

export interface FileHeader {
  segment: number;
  prefix: Buffer;
  raw: Buffer;
}

export function encryptedSize(
  plainSize: number,
  segment = DEFAULT_SEGMENT,
): number {
  const n = Math.max(1, Math.ceil(plainSize / segment));
  return FILE_HEADER_LEN + plainSize + n * FILE_TAG_LEN;
}

export function segmentCount(plainSize: number, segment: number): number {
  return Math.max(1, Math.ceil(plainSize / segment));
}

function makeHeader(segment: number): FileHeader {
  const raw = Buffer.alloc(FILE_HEADER_LEN);
  FILE_MAGIC.copy(raw, 0);
  raw.writeUInt32BE(segment, 4);
  const prefix = randomBytes(8);
  prefix.copy(raw, 8);
  return { segment, prefix, raw };
}

export function parseHeader(raw: Buffer): FileHeader {
  if (raw.length < FILE_HEADER_LEN || !raw.subarray(0, 4).equals(FILE_MAGIC))
    throw new KeyringError('stored file is not MCF1');
  const segment = raw.readUInt32BE(4);
  if (segment < 1024 || segment > 16 * 1024 * 1024)
    throw new KeyringError('stored file segment size is out of range');
  return {
    segment,
    prefix: Buffer.from(raw.subarray(8, 16)),
    raw: Buffer.from(raw.subarray(0, FILE_HEADER_LEN)),
  };
}

const iv = (h: FileHeader, i: number) => {
  const b = Buffer.alloc(12);
  h.prefix.copy(b, 0);
  b.writeUInt32BE(i, 8);
  return b;
};
const aad = (h: FileHeader, i: number, last: boolean) => {
  const b = Buffer.alloc(FILE_HEADER_LEN + 5);
  h.raw.copy(b, 0);
  b.writeUInt32BE(i, FILE_HEADER_LEN);
  b[FILE_HEADER_LEN + 4] = last ? 1 : 0;
  return b;
};

export function sealSegment(
  key: Buffer,
  h: FileHeader,
  i: number,
  last: boolean,
  plain: Buffer,
): Buffer {
  const c = createCipheriv('aes-256-gcm', key, iv(h, i));
  c.setAAD(aad(h, i, last));
  return Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
}

export function openSegment(
  key: Buffer,
  h: FileHeader,
  i: number,
  last: boolean,
  sealed: Buffer,
): Buffer {
  if (sealed.length < FILE_TAG_LEN)
    throw new KeyringError('stored file segment is truncated');
  const d = createDecipheriv('aes-256-gcm', key, iv(h, i));
  d.setAAD(aad(h, i, last));
  d.setAuthTag(sealed.subarray(sealed.length - FILE_TAG_LEN));
  return Buffer.concat([
    d.update(sealed.subarray(0, sealed.length - FILE_TAG_LEN)),
    d.final(),
  ]);
}

export interface SealedFile {
  /** the object body, produced one segment at a time */
  body: Readable;
  /** its exact length, for the storage PUT */
  size: number;
  /** the wrapped file key for the object metadata: k1.<keyId>.<wrapped> */
  wrappedKey: string;
}

/**
 * Encrypts a file for storage. The upload already holds the bytes (the virus scan needs them), so the plaintext is
 * read in place; only one sealed segment exists at a time on top of it.
 */
export function sealFile(
  plain: Buffer,
  kr: MessageKeyring,
  segment = DEFAULT_SEGMENT,
): SealedFile {
  const key = randomBytes(32);
  const h = makeHeader(segment);
  const n = segmentCount(plain.length, segment);
  function* parts(): Generator<Buffer> {
    yield h.raw;
    for (let i = 0; i < n; i++)
      yield sealSegment(
        key,
        h,
        i,
        i === n - 1,
        plain.subarray(i * segment, (i + 1) * segment),
      );
  }
  return {
    body: Readable.from(parts(), { objectMode: false }),
    size: encryptedSize(plain.length, segment),
    wrappedKey: wrapMessageKey(key, kr, 'fek'),
  };
}

/** The file key of a stored object; a value that is not a wrapped key (or an unknown key id) throws. */
export function fileKey(wrapped: string, kr: MessageKeyring | null): Buffer {
  if (!messageKeyId(wrapped))
    throw new KeyringError('stored file key is malformed');
  return unwrapMessageKey(wrapped, kr, 'fek');
}

export interface PlainRange {
  start: number;
  end: number; // inclusive
}

/** The stored byte range that holds plain bytes start..end, and the first segment index. */
export function sealedRange(r: PlainRange, plainSize: number, segment: number) {
  const first = Math.floor(r.start / segment);
  const last = Math.floor(r.end / segment);
  const at = (i: number) => FILE_HEADER_LEN + i * (segment + FILE_TAG_LEN);
  const lastLen = Math.min(segment, plainSize - last * segment) + FILE_TAG_LEN;
  return {
    first,
    last,
    offset: at(first),
    length: at(last) - at(first) + lastLen,
  };
}

/**
 * Decrypts stored segments first..last as they stream in (one segment buffered at a time) and emits only the plain
 * bytes of the asked range. A bad tag, a short object or extra bytes fail the stream: the reader gets a cut
 * response, never wrong bytes.
 */
export class OpenFileStream extends Transform {
  private buf: Buffer = Buffer.alloc(0);
  private i: number;
  private pos: number; // plain offset of the next segment

  constructor(
    private readonly key: Buffer,
    private readonly h: FileHeader,
    private readonly plainSize: number,
    first: number,
    private readonly lastIdx: number,
    private readonly range: PlainRange,
  ) {
    super();
    this.i = first;
    this.pos = first * h.segment;
  }

  private sealedLen(i: number) {
    return (
      Math.min(this.h.segment, this.plainSize - i * this.h.segment) +
      FILE_TAG_LEN
    );
  }

  private drain(): void {
    while (
      this.i <= this.lastIdx &&
      this.buf.length >= this.sealedLen(this.i)
    ) {
      const len = this.sealedLen(this.i);
      const total = segmentCount(this.plainSize, this.h.segment);
      const plain = openSegment(
        this.key,
        this.h,
        this.i,
        this.i === total - 1,
        this.buf.subarray(0, len),
      );
      this.buf = this.buf.subarray(len);
      const from = Math.max(0, this.range.start - this.pos);
      const to = Math.min(plain.length, this.range.end - this.pos + 1);
      if (to > from) this.push(plain.subarray(from, to));
      this.pos += plain.length;
      this.i++;
    }
  }

  _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    try {
      this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
      this.drain();
      if (this.i > this.lastIdx && this.buf.length)
        throw new KeyringError('stored file has extra bytes');
      cb();
    } catch (e) {
      cb(e as Error);
    }
  }

  _flush(cb: TransformCallback): void {
    if (this.i <= this.lastIdx)
      cb(new KeyringError('stored file is truncated'));
    else cb();
  }
}

/** Parses one `Range: bytes=a-b` / `bytes=a-` / `bytes=-n`. null = whole file; 'bad' = 416. */
export function parseRange(
  header: string | undefined,
  size: number,
): PlainRange | null | 'bad' {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === '' && m[2] === '')) return 'bad';
  let start: number;
  let end: number;
  if (m[1] === '') {
    const n = Number(m[2]);
    if (n === 0) return 'bad';
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start > end ||
    start >= size
  )
    return 'bad';
  return { start, end };
}
