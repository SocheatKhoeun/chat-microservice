/**
 * C4 (messages-telegram, G's server order): renders page 1 of an uploaded PDF to a small WebP, in its own worker
 * thread so a hostile or huge file cannot stall the event loop or take the main heap (the parent kills it on a timer).
 * The file has passed the AV scan before it gets here. pdf.js runs with eval off, no font faces, no XFA, no fetches.
 * Module paths come from the parent (resolved there), so this file works wherever it is loaded from.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';

export type PdfThumbJob = {
  data: Uint8Array;
  pdfjs: string; // .../pdfjs-dist/legacy/build/pdf.mjs
  pdfjsDir: string; // .../pdfjs-dist/ (standard_fonts/, cmaps/)
  canvas: string; // .../@napi-rs/canvas/index.js
  maxWidth: number;
  maxHeight: number;
  quality: number;
};

export type PdfThumbReply =
  | {
      ok: true;
      width: number;
      height: number;
      pages: number;
      image: Uint8Array;
    }
  | { ok: false; reason: string };

type PdfJs = {
  getDocument(o: Record<string, unknown>): {
    promise: Promise<{
      numPages: number;
      getPage(n: number): Promise<{
        getViewport(o: { scale: number }): { width: number; height: number };
        render(o: Record<string, unknown>): { promise: Promise<void> };
      }>;
    }>;
    destroy(): Promise<void>;
  };
};
type CanvasMod = {
  createCanvas(
    w: number,
    h: number,
  ): {
    getContext(k: '2d'): {
      fillStyle: string;
      fillRect(x: number, y: number, w: number, h: number): void;
    };
    encode(f: 'webp', q: number): Promise<Buffer>;
  };
};

async function run(job: PdfThumbJob): Promise<PdfThumbReply> {
  const pdfjs = (await import(pathToFileURL(job.pdfjs).href)) as PdfJs;
  const canvasMod = (await import(pathToFileURL(job.canvas).href)) as CanvasMod;
  const task = pdfjs.getDocument({
    data: job.data,
    isEvalSupported: false,
    disableFontFace: true,
    enableXfa: false,
    disableAutoFetch: true,
    disableStream: true,
    useWorkerFetch: false,
    maxImageSize: 16_000_000,
    verbosity: 0,
    standardFontDataUrl: `${job.pdfjsDir}/standard_fonts/`,
    cMapUrl: `${job.pdfjsDir}/cmaps/`,
    cMapPacked: true,
  });
  try {
    const doc = await task.promise;
    const page = await doc.getPage(1);
    const v1 = page.getViewport({ scale: 1 });
    if (!(v1.width > 0 && v1.height > 0))
      return { ok: false, reason: 'no_page_size' };
    const scale = Math.min(job.maxWidth / v1.width, job.maxHeight / v1.height);
    const vp = page.getViewport({ scale });
    const width = Math.max(1, Math.min(job.maxWidth, Math.ceil(vp.width)));
    const height = Math.max(1, Math.min(job.maxHeight, Math.ceil(vp.height)));
    const canvas = canvasMod.createCanvas(width, height);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    await page.render({ canvasContext: ctx, canvas, viewport: vp }).promise;
    const image = await canvas.encode('webp', job.quality);
    return {
      ok: true,
      width,
      height,
      pages: doc.numPages,
      image: new Uint8Array(image),
    };
  } finally {
    await task.destroy().catch(() => undefined);
  }
}

if (parentPort) {
  const port = parentPort;
  run(workerData as PdfThumbJob).then(
    (r) => port.postMessage(r),
    (e: unknown) =>
      port.postMessage({
        ok: false,
        reason: (e instanceof Error ? e.name : 'error').slice(0, 40),
      } satisfies PdfThumbReply),
  );
}
