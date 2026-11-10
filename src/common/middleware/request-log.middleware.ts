import { Injectable, Logger, NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import type { oauth_clients, users } from '../../../generated/prisma/client';
import type { AccessTokenPayload } from 'src/modules/auth/login/login.model';

type LoggedRequest = Request & {
  user?: users;
  token?: AccessTokenPayload;
  oauthClient?: oauth_clients;
};

@Injectable()
export class RequestLogMiddleware implements NestMiddleware {
  private readonly logger = new Logger('RequestLog');

  use(req: LoggedRequest, res: Response, next: NextFunction) {
    const startedAt = Date.now();
    const [path] = req.originalUrl.split('?');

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
