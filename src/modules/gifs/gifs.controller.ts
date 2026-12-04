import {
  Controller,
  Get,
  Param,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiExcludeEndpoint,
  ApiOperation,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';
import { OauthJwtGuard } from '../../common/guards/oauth-jwt/oauth-jwt.guard';
import { GifService } from './gif.service';

/**
 * messages-telegram P3, T2: GIF search (signed-in user) and the GIF media chat serves (ticket in the URL, for
 * <img> tags). Both answer 404 unless CHAT_GIF_PROXY=on. Only the search words reach the provider (gif.service.ts).
 */
@ApiTags('Mobile - GIF search')
@Controller('v1/gifs')
export class GifsController {
  constructor(private readonly gifs: GifService) {}

  @Get('search')
  @ApiBearerAuth()
  @UseGuards(OauthJwtGuard)
  @ApiOperation({
    summary:
      'Search GIFs (G-rated). Items carry chat media URLs (preview_url, url); next is the page cursor or null.',
  })
  @ApiQuery({ name: 'q', required: true, description: '1..50 characters' })
  @ApiQuery({
    name: 'limit',
    required: false,
    description: '1..50, default 24',
  })
  @ApiQuery({
    name: 'pos',
    required: false,
    description: 'next from the previous page',
  })
  search(
    @Req() req: { user: { id: string } },
    @Query() query: Record<string, unknown>,
  ) {
    return this.gifs.search(req.user.id, {
      q: query.q,
      limit: query.limit,
      pos: query.pos,
    });
  }

  @Get('trending')
  @ApiBearerAuth()
  @UseGuards(OauthJwtGuard)
  @ApiOperation({
    summary:
      'T2 web: trending GIFs (G-rated) for the picker before anything is typed. Same items and paging as search.',
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    description: '1..50, default 24',
  })
  @ApiQuery({
    name: 'pos',
    required: false,
    description: 'next from the previous page',
  })
  trending(
    @Req() req: { user: { id: string } },
    @Query() query: Record<string, unknown>,
  ) {
    return this.gifs.trending(req.user.id, {
      limit: query.limit,
      pos: query.pos,
    });
  }

  @Get('status')
  @ApiBearerAuth()
  @UseGuards(OauthJwtGuard)
  @ApiOperation({
    summary:
      'T2 web: { enabled } = the picker may show its GIF tab (a provider and key are set). 404 while CHAT_GIF_PROXY is off.',
  })
  status() {
    return this.gifs.status();
  }

  @Get('m/:ticket/:id/:rendition')
  @ApiExcludeEndpoint()
  async media(
    @Param('ticket') ticket: string,
    @Param('id') id: string,
    @Param('rendition') rendition: string,
    @Res() res: Response,
  ): Promise<void> {
    const m = await this.gifs.openMedia(ticket, id, rendition);
    res.status(m.status).set(m.headers).end(m.body);
  }
}
