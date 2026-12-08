import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { OauthJwtGuard } from '../../common/guards/oauth-jwt/oauth-jwt.guard';
import { SettingService } from '../../core/services/setting/setting.service';
import { AttachmentFilesController } from './attachment-files.controller';
import { AttachmentsController } from './attachments.controller';
import { AttachmentsService } from './attachments.service';

import { StickerRoleService } from '../../common/services/sticker-role/sticker-role.service';
import { SessionCheckService } from '../../common/services/session-check/session-check.service';
import { FileSessionGate } from '../../common/services/session-check/file-session-gate';

@Module({
  imports: [JwtModule.register({})],
  controllers: [AttachmentsController, AttachmentFilesController],
  // T3: StickerRoleService decides who may open an organization's sticker
  providers: [
    SettingService,
    OauthJwtGuard,
    AttachmentsService,
    StickerRoleService,
    // chat-file-links: every open asks whether the ticket's OMS session is still live
    SessionCheckService,
    FileSessionGate,
  ],
})
export class AttachmentsModule {}
