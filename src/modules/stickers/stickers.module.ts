import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { OauthJwtGuard } from '../../common/guards/oauth-jwt/oauth-jwt.guard';
import { StickerRoleService } from '../../common/services/sticker-role/sticker-role.service';
import { PrismaService } from '../../core/services/prisma/prisma.service';
import { SettingService } from '../../core/services/setting/setting.service';
import { AttachmentsService } from '../attachments/attachments.service';
import { MessagesModule } from '../messages/messages.module';
import { StickersController } from './stickers.controller';
import { StickersService } from './stickers.service';

/** messages-tg-t3-stickers (CHAT_STICKERS=on). The images are served by the attachments ticket route (/stickers/). */
@Module({
  imports: [JwtModule.register({}), MessagesModule],
  controllers: [StickersController],
  providers: [
    PrismaService,
    SettingService,
    OauthJwtGuard,
    StickerRoleService,
    AttachmentsService,
    StickersService,
  ],
})
export class StickersModule {}
