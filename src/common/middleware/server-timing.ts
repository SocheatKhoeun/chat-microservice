import type { NextFunction, Request, Response } from 'express';

/**
 * chat-p3-timing-server-side: every answer carries `Server-Timing: app;dur=<ms>`, the app's own time from the
 * request reaching this middleware to the response head being written. A caller on a loaded machine (the
 * localhost smoke) can then tell the server's time apart from its own event-loop delay. The value is a duration
 * only: no route, user or id. An answer that already set its own Server-Timing keeps it.
 */
export function serverTimingMiddleware(now: () => bigint = () => process.hrtime.bigint()) {
  return (_req: Request, res: Response, next: NextFunction) => {
    const start = now();
    const writeHead = res.writeHead;
    res.writeHead = function (this: Response, ...args: unknown[]) {
      if (!this.headersSent && !this.hasHeader('server-timing')) {
        const ms = Number(now() - start) / 1e6;
        this.setHeader('Server-Timing', `app;dur=${ms.toFixed(1)}`);
      }
      return (writeHead as (...a: unknown[]) => Response).apply(this, args);
    } as Response['writeHead'];
    next();
  };
}
