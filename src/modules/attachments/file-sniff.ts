import { attachment_type } from '../../../generated/prisma/enums';

/**
 * Upload allowlist checked on the file's own bytes (magic numbers), never on its name or the client's
 * Content-Type. Anything not listed (exe, html, svg, js, plain zip, scripts, macro-enabled Office) is refused.
 *
 * `inline` is true only for raster images a browser shows without running anything (jpeg, png, gif, webp);
 * everything else is served with `Content-Disposition: attachment`.
 */
export interface SniffedFile {
  mime: string;
  ext: string;
  kind: attachment_type;
  inline: boolean;
}

const ascii = (b: Buffer, at: number, s: string) =>
  b.length >= at + s.length && b.toString('latin1', at, at + s.length) === s;
const bytes = (b: Buffer, at: number, sig: number[]) =>
  b.length >= at + sig.length && sig.every((v, i) => b[at + i] === v);
const has = (b: Buffer, s: string) => b.indexOf(s, 0, 'latin1') !== -1;
const hasUtf16 = (b: Buffer, s: string) =>
  b.indexOf(Buffer.from(s, 'utf16le')) !== -1;

const file = (
  mime: string,
  ext: string,
  kind: attachment_type = attachment_type.file,
): SniffedFile => ({
  mime,
  ext,
  kind,
  inline: false,
});
const image = (mime: string, ext: string, inline = true): SniffedFile => ({
  mime,
  ext,
  kind: attachment_type.image,
  inline,
});

/** ISO-BMFF (`....ftyp<brand>`): mp4/mov/m4a/3gp/heic, by major brand. */
function isoBmff(b: Buffer): SniffedFile | null {
  if (!ascii(b, 4, 'ftyp')) return null;
  const brand = b.toString('latin1', 8, 12);
  if (['heic', 'heix', 'heim', 'heis', 'hevc', 'mif1', 'msf1'].includes(brand))
    return image('image/heic', 'heic', false);
  if (brand === 'M4A ' || brand === 'M4B ')
    return file('audio/mp4', 'm4a', attachment_type.audio);
  if (brand === 'qt  ')
    return file('video/quicktime', 'mov', attachment_type.video);
  if (brand.startsWith('3g'))
    return file('video/3gpp', '3gp', attachment_type.video);
  if (
    [
      'isom',
      'iso2',
      'iso4',
      'iso5',
      'iso6',
      'mp41',
      'mp42',
      'avc1',
      'MSNV',
      'dash',
      'M4V ',
    ].includes(brand)
  )
    return file('video/mp4', 'mp4', attachment_type.video);
  return null;
}

/** OOXML (docx/xlsx/pptx) is a zip whose entries name the part; a plain zip or a macro-enabled file is refused. */
function ooxml(b: Buffer): SniffedFile | null {
  if (!bytes(b, 0, [0x50, 0x4b, 0x03, 0x04]) || !has(b, '[Content_Types].xml'))
    return null;
  if (has(b, 'vbaProject.bin')) return null; // docm/xlsm/pptm: macros
  if (has(b, 'word/'))
    return file(
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'docx',
    );
  if (has(b, 'xl/'))
    return file(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'xlsx',
    );
  if (has(b, 'ppt/'))
    return file(
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'pptx',
    );
  return null;
}

/** Legacy Office (OLE compound file). Which of doc/xls/ppt comes from its own stream names; macros are refused. */
function ole(b: Buffer): SniffedFile | null {
  if (!bytes(b, 0, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]))
    return null;
  if (
    hasUtf16(b, '_VBA_PROJECT') ||
    hasUtf16(b, 'Macros') ||
    hasUtf16(b, '_VBA_PROJECT_CUR')
  )
    return null;
  if (hasUtf16(b, 'WordDocument')) return file('application/msword', 'doc');
  if (hasUtf16(b, 'Workbook') || hasUtf16(b, 'Book'))
    return file('application/vnd.ms-excel', 'xls');
  if (hasUtf16(b, 'PowerPoint Document'))
    return file('application/vnd.ms-powerpoint', 'ppt');
  return null; // msi, msg and other OLE containers
}

/** The allowed type of this file, or null when it is not on the allowlist. */
export function sniffFile(b: Buffer): SniffedFile | null {
  if (!b || b.length < 4) return null;
  if (bytes(b, 0, [0xff, 0xd8, 0xff])) return image('image/jpeg', 'jpg');
  if (bytes(b, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    return image('image/png', 'png');
  if (ascii(b, 0, 'GIF87a') || ascii(b, 0, 'GIF89a'))
    return image('image/gif', 'gif');
  if (ascii(b, 0, 'RIFF') && ascii(b, 8, 'WEBP'))
    return image('image/webp', 'webp');
  if (ascii(b, 0, 'RIFF') && ascii(b, 8, 'WAVE'))
    return file('audio/wav', 'wav', attachment_type.audio);
  if (ascii(b, 0, '%PDF-')) return file('application/pdf', 'pdf');
  if (ascii(b, 0, 'OggS'))
    return file('audio/ogg', 'ogg', attachment_type.audio); // voice notes (opus)
  if (ascii(b, 0, '#!AMR'))
    return file('audio/amr', 'amr', attachment_type.audio);
  if (ascii(b, 0, 'ID3'))
    return file('audio/mpeg', 'mp3', attachment_type.audio);
  if (b[0] === 0xff && (b[1] & 0xf6) === 0xf0)
    return file('audio/aac', 'aac', attachment_type.audio); // ADTS
  if (b[0] === 0xff && (b[1] & 0xe0) === 0xe0)
    return file('audio/mpeg', 'mp3', attachment_type.audio); // MPEG frame
  if (bytes(b, 0, [0x1a, 0x45, 0xdf, 0xa3])) {
    // EBML: webm (browser voice/video notes) or matroska
    const webm = has(b.subarray(0, 64), 'webm');
    return webm
      ? file('video/webm', 'webm', attachment_type.video)
      : file('video/x-matroska', 'mkv', attachment_type.video);
  }
  return isoBmff(b) ?? ooxml(b) ?? ole(b);
}

/**
 * A webm/ogg/mp4 recording can be a voice note or a video. The bytes have already been proven to be that
 * container; the client's type only chooses audio vs video for display, never what is allowed.
 */
export function refineMediaKind(
  s: SniffedFile,
  clientMime: string,
): SniffedFile {
  const audio = /^audio\//i.test(clientMime ?? '');
  if (audio && s.mime === 'video/webm')
    return { ...s, mime: 'audio/webm', kind: attachment_type.audio };
  if (audio && s.mime === 'video/mp4')
    return { ...s, mime: 'audio/mp4', ext: 'm4a', kind: attachment_type.audio };
  return s;
}

/**
 * multer hands the multipart file name over as latin1, so a Khmer name arrives as mojibake ("ឯកសារ" -> "á\x9E¯..").
 * Read it back as UTF-8 when it round-trips cleanly; a name that already holds characters above U+00FF, or whose
 * bytes are not valid UTF-8, is kept as it is.
 */
export function uploadedName(raw: string | undefined): string {
  const n = raw ?? '';
  if ([...n].some((c) => c.charCodeAt(0) > 0xff)) return n;
  const d = Buffer.from(n, 'latin1').toString('utf8');
  return d.includes('\uFFFD') ? n : d;
}

/** `Content-Disposition` for the stored object: inline only for safe images; the name is ASCII-safe + RFC 5987. */
export function contentDisposition(
  s: SniffedFile,
  originalName: string,
): string {
  const base =
    (originalName ?? '')
      .replace(/^.*[\\/]/, '')
      .replace(/\.[^.]*$/, '')
      .slice(0, 120) || 'file';
  const name = `${base}.${s.ext}`;
  const fallback = name.replace(/[^\x20-\x7e]|["\\%;]/g, '_');
  return `${s.inline ? 'inline' : 'attachment'}; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}
