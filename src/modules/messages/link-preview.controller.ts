import { Controller, Get, Query, Req, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiProperty,
  ApiPropertyOptional,
  ApiTags,
} from '@nestjs/swagger';
import { IsString, MaxLength } from 'class-validator';
import { OauthJwtGuard } from '../../common/guards/oauth-jwt/oauth-jwt.guard';
import { chatRateLimiter } from '../../common/services/rate-limit/rate-limit';
import { LinkPreviewDto } from './messages.model';
import { LinkPreviewService } from './link-preview.service';
import { PREVIEW_URL_MAX } from './link-preview.fetcher';

export class LinkPreviewQueryDto {
  @ApiProperty({ description: 'An http(s) link (ports 80/443).' })
  @IsString()
  @MaxLength(PREVIEW_URL_MAX)
  url!: string;
}

export class LinkPreviewLookupDto {
  @ApiPropertyOptional({ type: LinkPreviewDto, nullable: true })
  link_preview!: LinkPreviewDto | null;
}

/** P3e B20: what a link would show, for the composer. 404 unless CHAT_LINK_PREVIEW=on. */
@ApiTags('Mobile - Messages')
@ApiBearerAuth()
@UseGuards(OauthJwtGuard)
@Controller('v1/link-preview')
export class LinkPreviewController {
  constructor(private readonly linkPreviews: LinkPreviewService) {}

  @Get()
  @ApiOperation({
    summary:
      'The preview the server reads for a link (null when it has none or may not be fetched).',
  })
  @ApiOkResponse({ type: LinkPreviewLookupDto })
  async lookup(
    @Req() req: { user: { id: string } },
    @Query() query: LinkPreviewQueryDto,
  ) {
    if (this.linkPreviews.enabled)
      chatRateLimiter.assert('link_preview', req.user.id);
    return this.linkPreviews.lookup(query.url);
  }
}
