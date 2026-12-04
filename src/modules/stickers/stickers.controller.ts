import {
  Body,
  Controller,
  Get,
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
  ApiBearerAuth,
  ApiConsumes,
  ApiCreatedResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { OauthJwtGuard } from '../../common/guards/oauth-jwt/oauth-jwt.guard';
import { MessageResponseDto } from '../messages/messages.model';
import { STICKER_MAX_BYTES } from './sticker-image';
import {
  BlockStickerDto,
  CreateStickerPackDto,
  SendStickerDto,
  UpdateStickerDto,
  UpdateStickerPackDto,
} from './stickers.model';
import { StickersService } from './stickers.service';

type Req = { user: { id: string } };

/**
 * messages-tg-t3-stickers (CHAT_STICKERS=on; off = 404). Members: the picker list and sending. Managers: the OMS packs
 * (platform super admin) and their organization's packs (owner/admin); who is who comes from the api on each call.
 */
@ApiTags('Stickers')
@ApiBearerAuth()
@UseGuards(OauthJwtGuard)
@Controller('v1')
export class StickersController {
  constructor(private readonly stickers: StickersService) {}

  @Get('stickers')
  @ApiOperation({
    summary:
      "The sticker packs you may send from (OMS packs and your organization's).",
  })
  list(@Req() req: Req) {
    return this.stickers.list(req.user.id);
  }

  @Post('conversations/:conversation_hash/sticker')
  @ApiOperation({
    summary:
      'Send a sticker (a text message whose content is its emoji, with a sticker field).',
  })
  @ApiCreatedResponse({ type: MessageResponseDto })
  send(
    @Req() req: Req,
    @Param('conversation_hash') conversationHash: string,
    @Body() dto: SendStickerDto,
  ) {
    return this.stickers.send(req.user.id, conversationHash, dto);
  }

  @Get('stickers/admin/packs')
  @ApiOperation({
    summary:
      'The packs you manage (403 unless platform super admin or organization owner/admin).',
  })
  adminList(@Req() req: Req) {
    return this.stickers.adminList(req.user.id);
  }

  @Post('stickers/admin/packs')
  @ApiOperation({
    summary:
      'Create a pack: scope oms (platform super admin) or org (your organization).',
  })
  createPack(@Req() req: Req, @Body() dto: CreateStickerPackDto) {
    return this.stickers.createPack(req.user.id, dto);
  }

  @Patch('stickers/admin/packs/:pack_hash')
  @ApiOperation({
    summary:
      'Rename, reorder, archive/restore a pack or set its cover (404 if not yours to manage).',
  })
  updatePack(
    @Req() req: Req,
    @Param('pack_hash') packHash: string,
    @Body() dto: UpdateStickerPackDto,
  ) {
    return this.stickers.updatePack(req.user.id, packHash, dto);
  }

  @Post('stickers/admin/packs/:pack_hash/stickers')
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
    @Req() req: Req & { body?: Record<string, unknown> },
    @Param('pack_hash') packHash: string,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    return this.stickers.addSticker(
      req.user.id,
      packHash,
      file,
      req.body ?? {},
    );
  }

  @Patch('stickers/admin/packs/:pack_hash/stickers/:sticker_hash')
  @ApiOperation({
    summary:
      "Change a sticker's emoji, keywords, order, or archive/restore it.",
  })
  updateSticker(
    @Req() req: Req,
    @Param('pack_hash') packHash: string,
    @Param('sticker_hash') stickerHash: string,
    @Body() dto: UpdateStickerDto,
  ) {
    return this.stickers.updateSticker(req.user.id, packHash, stickerHash, dto);
  }

  @Post('stickers/admin/packs/:pack_hash/stickers/:sticker_hash/block')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Take a sticker down or restore it (platform super admin only, any pack).',
  })
  block(
    @Req() req: Req,
    @Param('pack_hash') packHash: string,
    @Param('sticker_hash') stickerHash: string,
    @Body() dto: BlockStickerDto,
  ) {
    return this.stickers.blockSticker(req.user.id, packHash, stickerHash, dto);
  }
}
