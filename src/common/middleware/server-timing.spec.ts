import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { serverTimingMiddleware } from './server-timing';

describe('serverTimingMiddleware', () => {
  let server: Server;
  let base: string;

  beforeAll(async () => {
    const app = express();
    app.use(serverTimingMiddleware());
    app.get('/slow', (_req, res) => {
      setTimeout(() => res.json({ ok: true }), 60);
    });
    app.get('/fast', (_req, res) => {
      res.status(204).end();
    });
    app.get('/own', (_req, res) => {
      res.setHeader('Server-Timing', 'db;dur=1');
      res.json({ ok: true });
    });
    app.get('/head', (_req, res) => {
      res.writeHead(201, { 'content-type': 'text/plain' });
      res.end('x');
    });
    await new Promise<void>((done) => {
      server = app.listen(0, '127.0.0.1', () => done());
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise((done) => server.close(done));
  });

  const dur = (h: string | null) => Number(/^app;dur=(\d+(?:\.\d)?)$/.exec(h ?? '')?.[1] ?? NaN);

  it('reports the app time of a slow answer (at least its 60 ms wait)', async () => {
    const r = await fetch(`${base}/slow`);
    expect(r.status).toBe(200);
    const ms = dur(r.headers.get('server-timing'));
    expect(ms).toBeGreaterThanOrEqual(55);
    expect(ms).toBeLessThan(5000);
  });

  it('reports a small duration on a fast answer with no body', async () => {
    const r = await fetch(`${base}/fast`);
    expect(r.status).toBe(204);
    expect(dur(r.headers.get('server-timing'))).toBeLessThan(1000);
  });

  it('keeps a Server-Timing the answer set itself', async () => {
    const r = await fetch(`${base}/own`);
    expect(r.headers.get('server-timing')).toBe('db;dur=1');
  });

  it('works when the handler writes the head itself with its own headers', async () => {
    const r = await fetch(`${base}/head`);
    expect(r.status).toBe(201);
    expect(r.headers.get('content-type')).toBe('text/plain');
    expect(Number.isFinite(dur(r.headers.get('server-timing')))).toBe(true);
  });

  it('uses the given clock (one decimal, milliseconds)', () => {
    const ticks = [1_000_000n, 1_000_000n + 12_345_678n];
    const mw = serverTimingMiddleware(() => ticks.shift() as bigint);
    const headers: Record<string, string> = {};
    const res = {
      headersSent: false,
      hasHeader: (k: string) => k in headers,
      setHeader: (k: string, v: string) => {
        headers[k.toLowerCase()] = v;
      },
      writeHead() {
        return this;
      },
    };
    const next = jest.fn();
    mw({} as never, res as never, next);
    (res as unknown as { writeHead: () => unknown }).writeHead();
    expect(next).toHaveBeenCalled();
    expect(headers['server-timing']).toBe('app;dur=12.3');
  });
});
