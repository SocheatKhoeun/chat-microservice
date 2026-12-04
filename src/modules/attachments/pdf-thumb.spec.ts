import { Logger } from '@nestjs/common';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as ts from 'typescript';
import {
  PdfThumbnailer,
  THUMB_MAX_BYTES,
  THUMB_MAX_H,
  THUMB_MAX_W,
  checkedThumb,
} from './pdf-thumb';
import { thumbBase, thumbPathFor } from './thumb-path';

/**
 * C4: page 1 of a PDF rendered to a small WebP in a worker thread. The real worker runs here (transpiled to a temp
 * .mjs: jest does not build dist), with the real pdf.js and canvas, on synthetic PDFs made in this file.
 */
function syntheticPdf(
  opts: { w?: number; h?: number; pages?: number; extra?: string } = {},
) {
  const { w = 595, h = 842, pages = 1, extra = '' } = opts;
  const stream =
    '0.2 0.4 0.8 rg 50 700 300 80 re f BT /F1 36 Tf 0 0 0 rg 60 600 Td (Hello C4) Tj ET';
  const kids = Array.from({ length: pages }, (_, i) => `${5 + i} 0 R`);
  const objs: string[] = [
    `<< /Type /Catalog /Pages 2 0 R ${extra} >>`,
    `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pages} >>`,
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  for (let i = 0; i < pages; i++)
    objs.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Contents 3 0 R /Resources << /Font << /F1 4 0 R >> >> >>`,
    );
  let out = '%PDF-1.4\n';
  const off: number[] = [];
  objs.forEach((o, i) => {
    off.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const x = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  out += off.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

let dir: string;
let workerFile: string;
beforeAll(() => {
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  dir = mkdtempSync(join(tmpdir(), 'c4-thumb-'));
  workerFile = join(dir, 'pdf-thumb.worker.mjs');
  const src = readFileSync(join(__dirname, 'pdf-thumb.worker.ts'), 'utf8');
  const js = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.ES2022,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  writeFileSync(workerFile, js);
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  jest.restoreAllMocks();
});

describe('PdfThumbnailer (real pdf.js + canvas in a worker)', () => {
  it('A4 page 1 -> a WebP that fits 480x640, with the page count', async () => {
    const t = await new PdfThumbnailer(workerFile).render(
      syntheticPdf({ pages: 3 }),
    );
    expect(t).not.toBeNull();
    expect(t!.image.toString('latin1', 0, 4)).toBe('RIFF');
    expect(t!.image.toString('latin1', 8, 12)).toBe('WEBP');
    expect(t!.height).toBe(THUMB_MAX_H);
    expect(t!.width).toBeLessThanOrEqual(THUMB_MAX_W);
    expect(Math.abs(t!.width / t!.height - 595 / 842)).toBeLessThan(0.01);
    expect(t!.pages).toBe(3);
  }, 30_000);

  it('a wide page is bounded by the width', async () => {
    const t = await new PdfThumbnailer(workerFile).render(
      syntheticPdf({ w: 2000, h: 500 }),
    );
    expect(t!.width).toBe(THUMB_MAX_W);
    expect(t!.height).toBe(120);
  }, 30_000);

  it('a document-level script does not stop the preview (pdf.js runs no scripts, eval off)', async () => {
    const t = await new PdfThumbnailer(workerFile).render(
      syntheticPdf({
        extra:
          '/OpenAction << /S /JavaScript /JS (app.alert\\(1\\); this.exportDataObject\\({}\\)) >>',
      }),
    );
    expect(t).not.toBeNull();
  }, 30_000);

  it('a broken PDF, an empty one or a non-PDF gives no thumbnail and does not throw', async () => {
    const th = new PdfThumbnailer(workerFile);
    for (const b of [
      Buffer.from('%PDF-1.7\n' + 'x'.repeat(2000)),
      Buffer.from('%PDF-'),
      Buffer.from('not a pdf at all'),
    ])
      expect(await th.render(b)).toBeNull();
  }, 30_000);

  it('too slow = killed and no thumbnail', async () => {
    const t = await new PdfThumbnailer(workerFile, 1).render(syntheticPdf());
    expect(t).toBeNull();
  });

  it('no compiled worker here = no thumbnail (never an error)', async () => {
    const t = await new PdfThumbnailer(join(dir, 'missing.js')).render(
      syntheticPdf(),
    );
    expect(t).toBeNull();
  });

  it('many at once: some may be skipped, none throws, every answer is a checked thumbnail or null', async () => {
    const th = new PdfThumbnailer(workerFile);
    const all = await Promise.all(
      Array.from({ length: 14 }, () => th.render(syntheticPdf())),
    );
    expect(all.filter((t) => t === null).length).toBeGreaterThanOrEqual(4);
    for (const t of all)
      if (t) expect(checkedThumb({ ok: true, ...t })).not.toBeNull();
  }, 60_000);
});

describe('checkedThumb: what the worker sends is checked before it is stored', () => {
  const webp = (n = 64) =>
    Buffer.concat([
      Buffer.from('RIFF'),
      Buffer.alloc(4),
      Buffer.from('WEBP'),
      Buffer.alloc(n),
    ]);
  const ok = { ok: true as const, width: 300, height: 400, pages: 1 };
  it('accepts a bounded WebP', () => {
    expect(checkedThumb({ ...ok, image: webp() })?.width).toBe(300);
  });
  it.each([
    ['too wide', { width: THUMB_MAX_W + 1 }],
    ['too tall', { height: THUMB_MAX_H + 1 }],
    ['zero', { width: 0 }],
    ['fraction', { height: 10.5 }],
    ['no pages', { pages: 0 }],
    [
      'not WebP',
      { image: Buffer.concat([Buffer.from('\x89PNG'), Buffer.alloc(80)]) },
    ],
    ['too big', { image: webp(THUMB_MAX_BYTES) }],
    ['empty', { image: Buffer.alloc(0) }],
  ])('refuses %s', (_n, change) => {
    const reply = { ...ok, image: webp(), ...change } as unknown as Parameters<
      typeof checkedThumb
    >[0];
    expect(checkedThumb(reply)).toBeNull();
  });
  it('refuses a failure or nothing', () => {
    expect(checkedThumb({ ok: false, reason: 'x' })).toBeNull();
    expect(checkedThumb(undefined)).toBeNull();
  });
});

describe('thumbnail paths', () => {
  it('a thumbnail lives next to its file and maps back to it', () => {
    const f = '/files/abc-0123-xyz.pdf';
    expect(thumbPathFor(f)).toBe('/files/abc-0123-xyz.pdf.thumb.webp');
    expect(thumbBase(thumbPathFor(f))).toBe(f);
    expect(thumbBase(f)).toBeNull();
    expect(thumbBase('.thumb.webp')).toBeNull();
  });
});
