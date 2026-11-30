import { attachment_type } from '../../../generated/prisma/enums';
import {
  contentDisposition,
  refineMediaKind,
  sniffFile,
  uploadedName,
} from './file-sniff';

const B = (...parts: (string | number[] | Buffer)[]) =>
  Buffer.concat(
    parts.map((p) =>
      typeof p === 'string'
        ? Buffer.from(p, 'latin1')
        : Buffer.isBuffer(p)
          ? p
          : Buffer.from(p),
    ),
  );
const pad = Buffer.alloc(32);
const u16 = (s: string) => Buffer.from(s, 'utf16le');
const OLE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const zip = (...names: string[]) =>
  B([0x50, 0x4b, 0x03, 0x04], pad, ...names.map((n) => `${n}\0`));

export const FIXTURES = {
  jpeg: B([0xff, 0xd8, 0xff, 0xe0], pad),
  png: B([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], pad),
  gif: B('GIF89a', pad),
  webp: B('RIFF', [0, 0, 0, 0], 'WEBPVP8 ', pad),
  heic: B([0, 0, 0, 0x18], 'ftypheic', pad),
  pdf: B('%PDF-1.7\n', pad),
  docx: zip('[Content_Types].xml', 'word/document.xml'),
  xlsx: zip('[Content_Types].xml', 'xl/workbook.xml'),
  pptx: zip('[Content_Types].xml', 'ppt/presentation.xml'),
  doc: Buffer.concat([B(OLE), pad, u16('WordDocument')]),
  xls: Buffer.concat([B(OLE), pad, u16('Workbook')]),
  ppt: Buffer.concat([B(OLE), pad, u16('PowerPoint Document')]),
  ogg: B('OggS', pad),
  mp3: B('ID3', [3, 0], pad),
  mp3frame: B([0xff, 0xfb, 0x90, 0x00], pad),
  aac: B([0xff, 0xf1, 0x50, 0x80], pad),
  amr: B('#!AMR\n', pad),
  wav: B('RIFF', [0, 0, 0, 0], 'WAVEfmt ', pad),
  m4a: B([0, 0, 0, 0x20], 'ftypM4A ', pad),
  mp4: B([0, 0, 0, 0x20], 'ftypisom', pad),
  mov: B([0, 0, 0, 0x14], 'ftypqt  ', pad),
  gp3: B([0, 0, 0, 0x14], 'ftyp3gp5', pad),
  webm: B([0x1a, 0x45, 0xdf, 0xa3], [0x9f, 0x42, 0x82, 0x84], 'webm', pad),
  mkv: B([0x1a, 0x45, 0xdf, 0xa3], [0x9f, 0x42, 0x82, 0x88], 'matroska', pad),
};

describe('sniffFile: the allowlist', () => {
  it.each([
    ['jpeg', 'image/jpeg', 'jpg', attachment_type.image, true],
    ['png', 'image/png', 'png', attachment_type.image, true],
    ['gif', 'image/gif', 'gif', attachment_type.image, true],
    ['webp', 'image/webp', 'webp', attachment_type.image, true],
    ['heic', 'image/heic', 'heic', attachment_type.image, false],
    ['pdf', 'application/pdf', 'pdf', attachment_type.file, false],
    [
      'docx',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'docx',
      attachment_type.file,
      false,
    ],
    [
      'xlsx',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'xlsx',
      attachment_type.file,
      false,
    ],
    [
      'pptx',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'pptx',
      attachment_type.file,
      false,
    ],
    ['doc', 'application/msword', 'doc', attachment_type.file, false],
    ['xls', 'application/vnd.ms-excel', 'xls', attachment_type.file, false],
    [
      'ppt',
      'application/vnd.ms-powerpoint',
      'ppt',
      attachment_type.file,
      false,
    ],
    ['ogg', 'audio/ogg', 'ogg', attachment_type.audio, false],
    ['mp3', 'audio/mpeg', 'mp3', attachment_type.audio, false],
    ['mp3frame', 'audio/mpeg', 'mp3', attachment_type.audio, false],
    ['aac', 'audio/aac', 'aac', attachment_type.audio, false],
    ['amr', 'audio/amr', 'amr', attachment_type.audio, false],
    ['wav', 'audio/wav', 'wav', attachment_type.audio, false],
    ['m4a', 'audio/mp4', 'm4a', attachment_type.audio, false],
    ['mp4', 'video/mp4', 'mp4', attachment_type.video, false],
    ['mov', 'video/quicktime', 'mov', attachment_type.video, false],
    ['gp3', 'video/3gpp', '3gp', attachment_type.video, false],
    ['webm', 'video/webm', 'webm', attachment_type.video, false],
    ['mkv', 'video/x-matroska', 'mkv', attachment_type.video, false],
  ] as const)('%s -> %s', (k, mime, ext, kind, inline) => {
    expect(sniffFile(FIXTURES[k])).toEqual({ mime, ext, kind, inline });
  });
});

describe('sniffFile: attacks are refused (null -> 415)', () => {
  it.each([
    [
      'a Windows exe (MZ), whatever its name',
      B('MZ', [0x90, 0], pad, 'This program cannot be run in DOS mode'),
    ],
    ['an ELF binary', B([0x7f], 'ELF', pad)],
    ['a Mach-O binary', B([0xcf, 0xfa, 0xed, 0xfe], pad)],
    ['html sent as a png', B('<!DOCTYPE html><html><script>alert(1)</script>')],
    [
      'html with a leading BOM and spaces',
      B([0xef, 0xbb, 0xbf], '  <html><body onload=x()>'),
    ],
    [
      'svg (script-capable)',
      B(
        '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"><script/></svg>',
      ),
    ],
    ['bare svg', B('<svg onload="alert(1)"/>')],
    ['javascript', B('alert(document.cookie)')],
    ['a shell script', B('#!/bin/sh\nrm -rf /')],
    ['a plain zip (no Office part)', zip('payload.exe')],
    [
      'a zip that only names [Content_Types].xml',
      zip('[Content_Types].xml', 'evil.js'),
    ],
    [
      'a macro-enabled docm',
      zip('[Content_Types].xml', 'word/document.xml', 'word/vbaProject.bin'),
    ],
    [
      'a legacy doc with VBA macros',
      Buffer.concat([
        B(OLE),
        pad,
        u16('WordDocument'),
        u16('Macros'),
        u16('_VBA_PROJECT'),
      ]),
    ],
    [
      'an msi / other OLE container',
      Buffer.concat([B(OLE), pad, u16('SummaryInformation')]),
    ],
    [
      'a RIFF that is neither WEBP nor WAVE (avi)',
      B('RIFF', [0, 0, 0, 0], 'AVI LIST', pad),
    ],
    ['an unknown ftyp brand', B([0, 0, 0, 0x18], 'ftypXXXX', pad)],
    ['plain text', B('hello world, just text')],
    ['too short to tell', B([0xff, 0xd8])],
    ['empty', Buffer.alloc(0)],
  ])('%s', (_name, buf) => {
    expect(sniffFile(buf)).toBeNull();
  });

  it('a polyglot is stored as the type of its first bytes, never as html', () => {
    const pdfHtml = B('%PDF-1.4\n<html><script>alert(1)</script></html>');
    expect(sniffFile(pdfHtml)).toMatchObject({
      mime: 'application/pdf',
      inline: false,
    });
    const pngHtml = Buffer.concat([
      FIXTURES.png,
      B('<html><script>alert(1)</script>'),
    ]);
    expect(sniffFile(pngHtml)?.mime).toBe('image/png');
  });
});

describe('refineMediaKind', () => {
  it('lets the client pick audio for a proven webm/mp4 recording', () => {
    expect(
      refineMediaKind(sniffFile(FIXTURES.webm)!, 'audio/webm;codecs=opus'),
    ).toMatchObject({ mime: 'audio/webm', kind: attachment_type.audio });
    expect(
      refineMediaKind(sniffFile(FIXTURES.mp4)!, 'audio/mp4'),
    ).toMatchObject({
      mime: 'audio/mp4',
      ext: 'm4a',
      kind: attachment_type.audio,
    });
  });

  it('never changes a non-media type', () => {
    expect(refineMediaKind(sniffFile(FIXTURES.pdf)!, 'audio/mpeg')).toEqual(
      sniffFile(FIXTURES.pdf),
    );
    expect(refineMediaKind(sniffFile(FIXTURES.png)!, 'text/html')).toEqual(
      sniffFile(FIXTURES.png),
    );
  });
});

describe('contentDisposition', () => {
  it("inline only for safe images; the extension is ours, not the client's", () => {
    expect(contentDisposition(sniffFile(FIXTURES.png)!, 'photo.exe')).toBe(
      `inline; filename="photo.png"; filename*=UTF-8''photo.png`,
    );
    expect(contentDisposition(sniffFile(FIXTURES.pdf)!, 'report.html')).toMatch(
      /^attachment; filename="report\.pdf"/,
    );
  });

  it('strips paths, quotes and header-breaking characters; Khmer names survive in filename*', () => {
    const d = contentDisposition(
      sniffFile(FIXTURES.pdf)!,
      '../../a"b;c\r\nX-Evil: 1.pdf',
    );
    expect(d).not.toMatch(/[\r\n]/);
    expect(d.split('filename=')[1].split(';')[0]).toMatch(/^"[^"\\;]*"$/);
    const k = contentDisposition(sniffFile(FIXTURES.docx)!, 'របាយការណ៍.docx');
    expect(k).toContain(
      `filename*=UTF-8''${encodeURIComponent('របាយការណ៍.docx')}`,
    );
    expect(k).toMatch(/filename="_+\.docx"/);
  });

  it('a name with no base becomes "file"', () => {
    expect(contentDisposition(sniffFile(FIXTURES.pdf)!, '')).toContain(
      'filename="file.pdf"',
    );
  });
});

describe('uploadedName (Khmer file names from multer)', () => {
  const asMulter = (n: string) => Buffer.from(n, 'utf8').toString('latin1');
  it.each(['ឯកសារ.pdf', 'report.pdf', 'café.docx', 'ລາວ ខ្មែរ.png'])(
    '%s round-trips',
    (n) => expect(uploadedName(asMulter(n))).toBe(n),
  );
  it('keeps a name that is already unicode, or not valid UTF-8 bytes, as it is', () => {
    expect(uploadedName('ឯកសារ.pdf')).toBe('ឯកសារ.pdf');
    expect(uploadedName('caf\xe9.pdf')).toBe('caf\xe9.pdf');
    expect(uploadedName(undefined)).toBe('');
  });
});
