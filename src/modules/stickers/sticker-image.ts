/**
 * messages-tg-t3-stickers: what a sticker image may be (v1). Static WebP or PNG only, checked on the bytes (never the
 * name or Content-Type): 128..512 px each side, the long side at most 1.25x the short one, at most 300 KB.
 * Animated files (APNG acTL, WebP ANIM/ANMF or the VP8X animation flag) wait for v2 and are refused.
 * Metadata is removed natively before the file is stored (chat has no image library): a PNG keeps only its image
 * chunks, a WebP only its image chunks with the VP8X EXIF/XMP/ICC flags cleared. Nothing is decoded or re-encoded.
 */
export const STICKER_MIN_PX = 128;
export const STICKER_MAX_PX = 512;
export const STICKER_MAX_RATIO = 1.25;
export const STICKER_MAX_BYTES = 300 * 1024;

export type StickerImageError =
  | 'STICKER_TYPE'
  | 'STICKER_ANIMATED'
  | 'STICKER_SIZE'
  | 'STICKER_DIMENSIONS'
  | 'STICKER_CORRUPT';

export interface StickerImage {
  mime: 'image/png' | 'image/webp';
  ext: 'png' | 'webp';
  width: number;
  height: number;
  /** the bytes to store: the upload without its metadata */
  bytes: Buffer;
}

export class StickerImageInvalid extends Error {
  constructor(readonly code: StickerImageError) {
    super(code);
  }
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** PNG chunks kept: the image itself and how its colours read; text, EXIF, ICC profiles and the rest go. */
const PNG_KEEP = new Set([
  'IHDR',
  'PLTE',
  'tRNS',
  'IDAT',
  'IEND',
  'sRGB',
  'gAMA',
]);
/** WebP chunks kept: the image and its alpha; EXIF, XMP and ICCP go. */
const WEBP_KEEP = new Set(['VP8 ', 'VP8L', 'VP8X', 'ALPH']);
const VP8X_ANIM = 0x02;
const VP8X_META = 0x04 | 0x08 | 0x20; // XMP, EXIF, ICC

const bad = (code: StickerImageError): never => {
  throw new StickerImageInvalid(code);
};

function png(b: Buffer): StickerImage {
  const keep: Buffer[] = [PNG_SIG];
  let off = 8;
  let width = 0;
  let height = 0;
  let ended = false;
  let chunks = 0;
  while (off < b.length) {
    if (off + 12 > b.length || ++chunks > 10_000) bad('STICKER_CORRUPT');
    const len = b.readUInt32BE(off);
    const type = b.toString('latin1', off + 4, off + 8);
    const end = off + 12 + len;
    if (len > b.length || end > b.length || !/^[A-Za-z]{4}$/.test(type))
      bad('STICKER_CORRUPT');
    if (chunks === 1) {
      if (type !== 'IHDR' || len !== 13) bad('STICKER_CORRUPT');
      width = b.readUInt32BE(off + 8);
      height = b.readUInt32BE(off + 12);
    }
    if (type === 'acTL' || type === 'fcTL' || type === 'fdAT')
      bad('STICKER_ANIMATED');
    if (PNG_KEEP.has(type)) keep.push(b.subarray(off, end));
    else if (type[0] === type[0].toUpperCase()) bad('STICKER_CORRUPT'); // an unknown critical chunk
    off = end;
    if (type === 'IEND') {
      ended = true;
      break;
    }
  }
  if (!ended) bad('STICKER_CORRUPT');
  return {
    mime: 'image/png',
    ext: 'png',
    width,
    height,
    bytes: Buffer.concat(keep),
  };
}

function webp(b: Buffer): StickerImage {
  if (b.length < 20) bad('STICKER_CORRUPT');
  const riff = b.readUInt32LE(4);
  if (riff + 8 > b.length || riff < 12) bad('STICKER_CORRUPT');
  const keep: Buffer[] = [];
  let off = 12;
  let width = 0;
  let height = 0;
  let image = false;
  let chunks = 0;
  const limit = riff + 8;
  while (off < limit) {
    if (off + 8 > limit || ++chunks > 1_000) bad('STICKER_CORRUPT');
    const tag = b.toString('latin1', off, off + 4);
    const len = b.readUInt32LE(off + 4);
    const data = off + 8;
    const end = data + len + (len & 1);
    if (len > limit || data + len > limit) bad('STICKER_CORRUPT');
    if (tag === 'ANIM' || tag === 'ANMF') bad('STICKER_ANIMATED');
    if (tag === 'VP8X') {
      if (len < 10) bad('STICKER_CORRUPT');
      if (b[data] & VP8X_ANIM) bad('STICKER_ANIMATED');
      width = b.readUIntLE(data + 4, 3) + 1;
      height = b.readUIntLE(data + 7, 3) + 1;
    } else if (tag === 'VP8 ' && !image) {
      if (
        len < 10 ||
        b[data + 3] !== 0x9d ||
        b[data + 4] !== 0x01 ||
        b[data + 5] !== 0x2a
      )
        bad('STICKER_CORRUPT');
      if (!width) {
        width = b.readUInt16LE(data + 6) & 0x3fff;
        height = b.readUInt16LE(data + 8) & 0x3fff;
      }
      image = true;
    } else if (tag === 'VP8L' && !image) {
      if (len < 5 || b[data] !== 0x2f) bad('STICKER_CORRUPT');
      const bits = b.readUInt32LE(data + 1);
      if (!width) {
        width = (bits & 0x3fff) + 1;
        height = ((bits >>> 14) & 0x3fff) + 1;
      }
      image = true;
    }
    if (WEBP_KEEP.has(tag)) {
      const chunk = Buffer.from(b.subarray(off, Math.min(end, limit)));
      if (tag === 'VP8X') chunk[8] &= ~VP8X_META;
      keep.push(chunk);
    }
    off = end;
  }
  if (!image) bad('STICKER_CORRUPT');
  const body = Buffer.concat(keep);
  const head = Buffer.alloc(12);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(body.length + 4, 4);
  head.write('WEBP', 8, 'latin1');
  return {
    mime: 'image/webp',
    ext: 'webp',
    width,
    height,
    bytes: Buffer.concat([head, body]),
  };
}

/** The checked sticker (metadata removed), or StickerImageInvalid with the reason. */
export function readStickerImage(raw: Buffer): StickerImage {
  if (!raw?.length) bad('STICKER_TYPE');
  if (raw.length > STICKER_MAX_BYTES) bad('STICKER_SIZE');
  let img: StickerImage;
  if (raw.length >= 8 && raw.subarray(0, 8).equals(PNG_SIG)) img = png(raw);
  else if (
    raw.length >= 12 &&
    raw.toString('latin1', 0, 4) === 'RIFF' &&
    raw.toString('latin1', 8, 12) === 'WEBP'
  )
    img = webp(raw);
  else return bad('STICKER_TYPE');
  const { width: w, height: h } = img;
  if (
    w < STICKER_MIN_PX ||
    h < STICKER_MIN_PX ||
    w > STICKER_MAX_PX ||
    h > STICKER_MAX_PX ||
    Math.max(w, h) / Math.min(w, h) > STICKER_MAX_RATIO
  )
    bad('STICKER_DIMENSIONS');
  return img;
}

export const STICKER_IMAGE_MESSAGE: Record<StickerImageError, string> = {
  STICKER_TYPE:
    'A sticker must be a WebP or PNG picture!||ស្ទីគ័រត្រូវតែជារូបភាព WebP ឬ PNG!',
  STICKER_ANIMATED:
    'Animated stickers are not allowed yet!||មិនទាន់អនុញ្ញាតស្ទីគ័រមានចលនានៅឡើយទេ!',
  STICKER_SIZE:
    'A sticker must be 300 KB or smaller!||ស្ទីគ័រត្រូវមានទំហំមិនលើស 300 KB!',
  STICKER_DIMENSIONS:
    'A sticker must be 128 to 512 pixels on each side and nearly square!||ស្ទីគ័រត្រូវមានទំហំ 128 ដល់ 512 ភីកសែលគ្រប់ជ្រុង និងស្ទើរតែការ៉េ!',
  STICKER_CORRUPT: 'This picture cannot be read!||មិនអាចអានរូបភាពនេះបានទេ!',
};
