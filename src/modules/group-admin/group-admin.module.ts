import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { ChatEventsModule } from '../../common/services/chat-events/chat-events.module';
import { OauthJwtGuard } from '../../common/guards/oauth-jwt/oauth-jwt.guard';
import { PrismaService } from '../../core/services/prisma/prisma.service';
import { SettingService } from '../../core/services/setting/setting.service';
import { ConversationsModule } from '../conversations/conversations.module';
import { GroupAdminController } from './group-admin.controller';
import { GroupAdminService } from './group-admin.service';

/** P4e (CHAT_GROUP_ADMIN=on): group admin log, rights, permissions, ban/restrict, slow mode. */
@Module({
  imports: [JwtModule.register({}), ChatEventsModule, ConversationsModule],
  controllers: [GroupAdminController],
  providers: [GroupAdminService, PrismaService, SettingService, OauthJwtGuard],
  exports: [GroupAdminService],
})
export class GroupAdminModule {}
