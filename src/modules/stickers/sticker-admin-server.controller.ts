import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  Patch,
  Post,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import {
  ApiBasicAuth,
  ApiConsumes,
  ApiHeader,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { OauthGuard } from '../../common/guards/oauth/oauth.guard';
import { STICKER_MAX_BYTES } from './sticker-image';
import { stickerAdminActor } from './sticker-admin-actor';
import {
  BlockStickerDto,
  CreateStickerPackDto,
  UpdateStickerDto,
  UpdateStickerPackDto,
} from './stickers.model';
import { StickersService } from './stickers.service';

type H = Record<string, unknown>;

/**
 * t3-platform-admin-officer (CEO Yes (b) 2026-12-05): Settings -> Chat stickers for web admins, who have no chat
 * user. Only the OMS api calls these (trusted client: Basic id + secret and its IP allow-list); it checks the web
 * session and names the actor and role in headers (sticker-admin-actor.ts). The same service as the member admin
 * routes: the same image, sha256 and limit checks, the same 404 for another organization's pack, the same audit lines.
 */
@ApiTags('Stickers admin (trusted client)')
@ApiBasicAuth()
@ApiHeader({ name: 'x-oms-actor', required: true })
@ApiHeader({
  name: 'x-oms-sticker-role',
  required: true,
  enum: ['platform', 'org'],
})
@ApiHeader({ name: 'x-oms-org-id', required: false })
@UseGuards(OauthGuard)
@Controller('v1/server/sticker-admin')
export class StickerAdminServerController {
  constructor(private readonly stickers: StickersService) {}

  @Get('packs')
  @ApiOperation({ summary: 'The packs this admin manages.' })
  list(@Headers() h: H) {
    return this.stickers.adminList(stickerAdminActor(h));
  }

  @Post('packs')
  @ApiOperation({
    summary: 'Create a pack (scope oms: platform; org: that organization).',
  })
  createPack(@Headers() h: H, @Body() dto: CreateStickerPackDto) {
    return this.stickers.createPack(stickerAdminActor(h), dto);
  }

  @Patch('packs/:pack_hash')
  @ApiOperation({
    summary: 'Rename, reorder, archive/restore a pack or set its cover.',
  })
  updatePack(
    @Headers() h: H,
    @Param('pack_hash') packHash: string,
    @Body() dto: UpdateStickerPackDto,
  ) {
    return this.stickers.updatePack(stickerAdminActor(h), packHash, dto);
  }

  @Post('packs/:pack_hash/stickers')
  @ApiConsumes('multipart/form-data')
  @ApiOperation({
    summary:
      'Add a sticker: "file" (static WebP/PNG, 128-512 px, <= 300 KB; scanned) + emoji, keywords_km, keywords_en, sort.',
  })
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      limits: {
        fileSize: STICKER_MAX_BYTES,
        files: 1,
        fields: 8,
        fieldSize: 1024,
      },
    }),
  )
  addSticker(
    @Headers() h: H,
    @Req() req: { body?: Record<string, unknown> },
    @Param('pack_hash') packHash: string,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    return this.stickers.addSticker(
      stickerAdminActor(h),
      packHash,
      file,
      req.body ?? {},
    );
  }

  @Patch('packs/:pack_hash/stickers/:sticker_hash')
  @ApiOperation({
    summary:
      "Change a sticker's emoji, keywords, order, or archive/restore it.",
  })
  updateSticker(
    @Headers() h: H,
    @Param('pack_hash') packHash: string,
    @Param('sticker_hash') stickerHash: string,
    @Body() dto: UpdateStickerDto,
  ) {
    return this.stickers.updateSticker(
      stickerAdminActor(h),
      packHash,
      stickerHash,
      dto,
    );
  }

  @Post('packs/:pack_hash/stickers/:sticker_hash/block')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Take a sticker down or restore it (platform only).',
  })
  block(
    @Headers() h: H,
    @Param('pack_hash') packHash: string,
    @Param('sticker_hash') stickerHash: string,
    @Body() dto: BlockStickerDto,
  ) {
    return this.stickers.blockSticker(
      stickerAdminActor(h),
      packHash,
      stickerHash,
      dto,
    );
  }
}
