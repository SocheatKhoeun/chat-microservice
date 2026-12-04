import {
  STICKER_MAX_BYTES,
  StickerImageInvalid,
  readStickerImage,
} from './sticker-image';

// --- tiny builders (headers only: nothing here is decoded) ---
const chunk = (type: string, data: Buffer) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  return Buffer.concat([
    len,
    Buffer.from(type, 'latin1'),
    data,
    Buffer.alloc(4),
  ]);
};
const ihdr = (w: number, h: number) => {
  const d = Buffer.alloc(13);
  d.writeUInt32BE(w, 0);
  d.writeUInt32BE(h, 4);
  d[8] = 8;
  d[9] = 6;
  return chunk('IHDR', d);
};
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const png = (w: number, h: number, extra: Buffer[] = [], idat = 16) =>
  Buffer.concat([
    PNG_SIG,
    ihdr(w, h),
    ...extra,
    chunk('IDAT', Buffer.alloc(idat, 7)),
    chunk('IEND', Buffer.alloc(0)),
  ]);

const wchunk = (tag: string, data: Buffer) => {
  const h = Buffer.alloc(8);
  h.write(tag, 0, 'latin1');
  h.writeUInt32LE(data.length, 4);
  return Buffer.concat([
    h,
    data,
    data.length & 1 ? Buffer.alloc(1) : Buffer.alloc(0),
  ]);
};
const riff = (chunks: Buffer[]) => {
  const body = Buffer.concat(chunks);
  const h = Buffer.alloc(12);
  h.write('RIFF', 0, 'latin1');
  h.writeUInt32LE(body.length + 4, 4);
  h.write('WEBP', 8, 'latin1');
  return Buffer.concat([h, body]);
};
const vp8l = (w: number, h: number) => {
  const d = Buffer.alloc(20, 0);
  d[0] = 0x2f;
  d.writeUInt32LE(((w - 1) & 0x3fff) | (((h - 1) & 0x3fff) << 14), 1);
  return wchunk('VP8L', d);
};
const vp8 = (w: number, h: number) => {
  const d = Buffer.alloc(30, 0);
  d[3] = 0x9d;
  d[4] = 0x01;
  d[5] = 0x2a;
  d.writeUInt16LE(w, 6);
  d.writeUInt16LE(h, 8);
  return wchunk('VP8 ', d);
};
const vp8x = (w: number, h: number, flags: number) => {
  const d = Buffer.alloc(10, 0);
  d[0] = flags;
  d.writeUIntLE(w - 1, 4, 3);
  d.writeUIntLE(h - 1, 7, 3);
  return wchunk('VP8X', d);
};
const code = (b: Buffer) => {
  try {
    readStickerImage(b);
  } catch (e) {
    if (e instanceof StickerImageInvalid) return e.code;
    throw e;
  }
  return 'ok';
};

describe('T3 sticker image (static WebP/PNG, 128-512 px, nearly square, <= 300 KB, metadata removed)', () => {
  it('a PNG: size read from IHDR; text/EXIF/ICC chunks removed; image chunks kept in order', () => {
    const exif = chunk('eXIf', Buffer.from('GPS 11.5,104.9'));
    const text = chunk('tEXt', Buffer.from('Author\0someone'));
    const icc = chunk('iCCP', Buffer.from('profile'));
    const img = readStickerImage(
      png(256, 240, [text, exif, icc, chunk('sRGB', Buffer.from([0]))]),
    );
    expect(img).toMatchObject({
      mime: 'image/png',
      ext: 'png',
      width: 256,
      height: 240,
    });
    const s = img.bytes.toString('latin1');
    expect(s).not.toContain('GPS');
    expect(s).not.toContain('Author');
    expect(s).not.toContain('iCCP');
    expect(s.indexOf('IHDR')).toBeLessThan(s.indexOf('sRGB'));
    expect(s.indexOf('IDAT')).toBeLessThan(s.indexOf('IEND'));
  });

  it('an animated PNG (acTL / fcTL) waits for v2', () => {
    expect(code(png(256, 256, [chunk('acTL', Buffer.alloc(8))]))).toBe(
      'STICKER_ANIMATED',
    );
    expect(code(png(256, 256, [chunk('fcTL', Buffer.alloc(26))]))).toBe(
      'STICKER_ANIMATED',
    );
  });

  it('a WebP (VP8L, VP8, VP8X): size read; EXIF/XMP/ICCP removed and their VP8X flags cleared', () => {
    expect(readStickerImage(riff([vp8l(300, 300)]))).toMatchObject({
      mime: 'image/webp',
      width: 300,
      height: 300,
    });
    expect(readStickerImage(riff([vp8(512, 450)]))).toMatchObject({
      width: 512,
      height: 450,
    });
    const meta = riff([
      vp8x(200, 200, 0x08 | 0x04 | 0x20 | 0x10),
      wchunk('ICCP', Buffer.from('profile')),
      wchunk('ALPH', Buffer.alloc(5, 1)),
      vp8l(200, 200),
      wchunk('EXIF', Buffer.from('GPS 11.5,104.9')),
      wchunk('XMP ', Buffer.from('<x:xmpmeta>someone</x:xmpmeta>')),
    ]);
    const img = readStickerImage(meta);
    expect(img).toMatchObject({ width: 200, height: 200 });
    const s = img.bytes.toString('latin1');
    for (const gone of ['GPS', 'xmpmeta', 'ICCP', 'EXIF'])
      expect(s).not.toContain(gone);
    expect(s).toContain('ALPH');
    expect(img.bytes[20] & (0x08 | 0x04 | 0x20)).toBe(0); // VP8X flags: alpha kept, metadata flags cleared
    expect(img.bytes[20] & 0x10).toBe(0x10);
    expect(img.bytes.readUInt32LE(4)).toBe(img.bytes.length - 8); // RIFF size rewritten
  });

  it('an animated WebP (VP8X flag, ANIM or ANMF) waits for v2', () => {
    expect(code(riff([vp8x(200, 200, 0x02), vp8l(200, 200)]))).toBe(
      'STICKER_ANIMATED',
    );
    expect(
      code(
        riff([
          vp8x(200, 200, 0),
          wchunk('ANIM', Buffer.alloc(6)),
          vp8l(200, 200),
        ]),
      ),
    ).toBe('STICKER_ANIMATED');
    expect(
      code(riff([vp8x(200, 200, 0), wchunk('ANMF', Buffer.alloc(20))])),
    ).toBe('STICKER_ANIMATED');
  });

  it('size rules: 128..512 each side, long side <= 1.25x short side', () => {
    expect(code(png(128, 128))).toBe('ok');
    expect(code(png(512, 512))).toBe('ok');
    expect(code(png(127, 128))).toBe('STICKER_DIMENSIONS');
    expect(code(png(513, 512))).toBe('STICKER_DIMENSIONS');
    expect(code(png(500, 400))).toBe('ok');
    expect(code(png(500, 399))).toBe('STICKER_DIMENSIONS');
    expect(code(riff([vp8l(512, 128)]))).toBe('STICKER_DIMENSIONS');
  });

  it('the bytes decide the type; too big, empty, other types and broken files are refused', () => {
    expect(code(Buffer.from('GIF89a........'))).toBe('STICKER_TYPE');
    expect(code(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBe(
      'STICKER_TYPE',
    );
    expect(code(Buffer.alloc(0))).toBe('STICKER_TYPE');
    expect(code(png(256, 256, [], STICKER_MAX_BYTES))).toBe('STICKER_SIZE');
    const cut = png(256, 256);
    expect(code(cut.subarray(0, cut.length - 12))).toBe('STICKER_CORRUPT'); // no IEND
    const lie = png(256, 256);
    lie.writeUInt32BE(0x7fffffff, 8 + 25); // the IDAT length runs past the end
    expect(code(lie)).toBe('STICKER_CORRUPT');
    expect(code(riff([wchunk('EXIF', Buffer.from('x'))]))).toBe(
      'STICKER_CORRUPT',
    ); // no image
    expect(code(png(256, 256, [chunk('ZZZZ', Buffer.alloc(2))]))).toBe(
      'STICKER_CORRUPT',
    ); // unknown critical chunk
  });
});
