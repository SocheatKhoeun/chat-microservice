import { Logger } from '@nestjs/common';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { PdfThumbJob, PdfThumbReply } from './pdf-thumb.worker';

/**
 * C4 (messages-telegram, G's server order; the web's P2 file card needs it): a server-made preview of a PDF's
 * first page. Best effort: any failure, timeout or busy moment means "no thumbnail" and the upload goes on as before.
 *
 * Bounds: one worker thread per render (heap capped, killed after THUMB_TIMEOUT_MS), at most THUMB_CONCURRENCY at
 * once and THUMB_QUEUE waiting (more = skipped), output at most THUMB_MAX_W x THUMB_MAX_H WebP under
 * THUMB_MAX_BYTES, checked again here before it is stored.
 */
export const THUMB_MAX_W = 480;
export const THUMB_MAX_H = 640;
export const THUMB_QUALITY = 78;
export const THUMB_TIMEOUT_MS = 8000;
export const THUMB_CONCURRENCY = 2;
export const THUMB_QUEUE = 8;
export const THUMB_MAX_BYTES = 512 * 1024;
export const THUMB_MIME = 'image/webp';
export const THUMB_EXT = 'webp';

export type PdfThumb = {
  width: number;
  height: number;
  pages: number;
  image: Buffer;
};

/** A WebP from the worker is trusted only after these checks (size, header, dimensions). */
export function checkedThumb(r: PdfThumbReply | undefined): PdfThumb | null {
  if (!r || r.ok !== true) return null;
  const img = Buffer.from(r.image ?? []);
  const intIn = (n: unknown, lo: number, hi: number) =>
    Number.isInteger(n) && (n as number) >= lo && (n as number) <= hi;
  if (
    !intIn(r.width, 1, THUMB_MAX_W) ||
    !intIn(r.height, 1, THUMB_MAX_H) ||
    !intIn(r.pages, 1, 1_000_000) ||
    img.length < 16 ||
    img.length > THUMB_MAX_BYTES ||
    img.toString('latin1', 0, 4) !== 'RIFF' ||
    img.toString('latin1', 8, 12) !== 'WEBP'
  )
    return null;
  return { width: r.width, height: r.height, pages: r.pages, image: img };
}

const resolveFrom = (id: string) => {
  try {
    return require.resolve(id);
  } catch {
    return null;
  }
};

export class PdfThumbnailer {
  private running = 0;
  private readonly waiting: (() => void)[] = [];
  private readonly log = new Logger('ChatThumbs');

  constructor(
    /** the compiled worker (dist); specs pass a transpiled copy */
    readonly workerFile: string = join(__dirname, 'pdf-thumb.worker.js'),
    readonly timeoutMs: number = THUMB_TIMEOUT_MS,
  ) {}

  /** Page 1 of this PDF as a small WebP, or null (not renderable, too slow, too busy, or no renderer here). */
  async render(pdf: Buffer): Promise<PdfThumb | null> {
    const pdfjs = resolveFrom('pdfjs-dist/legacy/build/pdf.mjs');
    const canvas = resolveFrom('@napi-rs/canvas');
    if (!pdfjs || !canvas || !existsSync(this.workerFile)) return null;
    if (this.running >= THUMB_CONCURRENCY) {
      if (this.waiting.length >= THUMB_QUEUE) {
        this.log.warn(JSON.stringify({ event: 'chat.thumb.skipped_busy' }));
        return null;
      }
      // a waiter takes over the slot of the render that ends (running stays the same)
      await new Promise<void>((go) => this.waiting.push(go));
    } else this.running++;
    const t0 = Date.now();
    try {
      const job: PdfThumbJob = {
        data: new Uint8Array(pdf),
        pdfjs,
        pdfjsDir: dirname(dirname(dirname(pdfjs))),
        canvas,
        maxWidth: THUMB_MAX_W,
        maxHeight: THUMB_MAX_H,
        quality: THUMB_QUALITY,
      };
      const reply = await this.inWorker(job);
      const thumb = checkedThumb(reply);
      if (!thumb)
        this.log.warn(
          JSON.stringify({
            event: 'chat.thumb.none',
            reason: reply && reply.ok === false ? reply.reason : 'bad_output',
            ms: Date.now() - t0,
            size: pdf.length,
          }),
        );
      return thumb;
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.running--;
    }
  }

  private inWorker(job: PdfThumbJob): Promise<PdfThumbReply | undefined> {
    return new Promise((done) => {
      let settled = false;
      const end = (r: PdfThumbReply | undefined) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        void w.terminate();
        done(r);
      };
      const w = new Worker(this.workerFile, {
        workerData: job,
        resourceLimits: {
          maxOldGenerationSizeMb: 192,
          maxYoungGenerationSizeMb: 32,
          stackSizeMb: 4,
        },
        stdout: true,
        stderr: true,
      });
      // the worker's console output is dropped: pdf.js warnings could echo text from the file
      w.stdout.resume();
      w.stderr.resume();
      const timer = setTimeout(
        () => end({ ok: false, reason: 'timeout' }),
        this.timeoutMs,
      );
      w.once('message', (m: PdfThumbReply) => end(m));
      w.once('error', (e: unknown) =>
        end({
          ok: false,
          reason: (e instanceof Error ? e.name : 'error').slice(0, 40),
        }),
      );
      w.once('exit', () => end({ ok: false, reason: 'exited' }));
    });
  }
}
