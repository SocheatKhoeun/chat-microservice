import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { ChatEventsModule } from '../../common/services/chat-events/chat-events.module';
import { PrismaService } from '../../core/services/prisma/prisma.service';
import { SettingService } from '../../core/services/setting/setting.service';
import { OauthJwtGuard } from '../../common/guards/oauth-jwt/oauth-jwt.guard';
import { OauthGuard } from '../../common/guards/oauth/oauth.guard';
import { ConversationRequestsController } from './conversation-requests.controller';
import { BlocksModule } from '../blocks/blocks.module';
import { ConversationsController } from './conversations.controller';
import { ConversationsService } from './conversations.service';
import { ConversationClearService } from './conversation-clear.service';
import { ConversationClearController } from './conversation-clear.controller';

@Module({
  imports: [JwtModule.register({}), ChatEventsModule, BlocksModule],
  controllers: [
    ConversationsController,
    ConversationRequestsController,
    // P3h E3: clear history / delete chat
    ConversationClearController,
  ],
  providers: [
    ConversationsService,
    ConversationClearService,
    PrismaService,
    SettingService,
    OauthJwtGuard,
    OauthGuard,
  ],
  exports: [ConversationsService],
})
export class ConversationsModule {}
