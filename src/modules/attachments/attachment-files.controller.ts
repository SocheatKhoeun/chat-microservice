import { Controller, Get, Headers, Param, Res } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import type { Response } from 'express';
import { AttachmentsService } from './attachments.service';

/**
 * P1d: chat's own file download. No bearer header (it is used by <img>/<video> tags): the ticket in the URL names
 * the viewer, and the service checks that viewer's access on every open. See file-ticket.util.ts.
 */
@ApiExcludeController()
@Controller('v1/attachments/f')
export class AttachmentFilesController {
  constructor(private readonly attachments: AttachmentsService) {}

  @Get(':ticket/*path')
  async open(
    @Param('ticket') ticket: string,
    @Param('path') path: string[] | string,
    @Headers('range') range: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    const parts = Array.isArray(path) ? path : String(path).split('/');
    const f = await this.attachments.open(ticket, '/' + parts.join('/'), range);
    if (f.status === 416) {
      res.status(416).set('Content-Range', `bytes */${f.size}`).end();
      return;
    }
    res.status(f.status).set(f.headers);
    const body = f.body!;
    body.on('error', () => res.destroy());
    body.pipe(res);
  }
}
