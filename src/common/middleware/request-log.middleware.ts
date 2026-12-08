import { Injectable, Logger, NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import type { oauth_clients, users } from '../../../generated/prisma/client';
import type { AccessTokenPayload } from 'src/modules/auth/login/login.model';

type LoggedRequest = Request & {
  user?: users;
  token?: AccessTokenPayload;
  oauthClient?: oauth_clients;
};

/**
 * release-sec-pass (2026-12-08): a chat file address (GET /api/v1/attachments/f/<ticket>/<path>) carries its ticket in the
 * path: the viewer, the OMS session and the HMAC, enough to open the file while that session is live. The log shows a
 * mark in its place.
 */
export const logPath = (path: string): string =>
  path.replace(/(\/attachments\/f\/)[^/]+/, '$1[ticket]');

@Injectable()
export class RequestLogMiddleware implements NestMiddleware {
  private readonly logger = new Logger('RequestLog');

  use(req: LoggedRequest, res: Response, next: NextFunction) {
    const startedAt = Date.now();
    const path = logPath(req.originalUrl.split('?')[0]);

    // 'close' also fires for aborted requests. The guards have run by now, so
    // the caller is known.
    res.once('close', () => {
      const status = res.writableFinished ? res.statusCode : 'aborted';
      const user = req.user?.id ?? '-';
      const client = req.oauthClient?.client_id ?? req.token?.client_id ?? '-';
      const durationMs = Date.now() - startedAt;

      this.logger.log(
        `${req.method} ${path} ${status} ${durationMs}ms user=${user} client=${client} ip=${req.ip}`,
      );
    });

    next();
  }
}
