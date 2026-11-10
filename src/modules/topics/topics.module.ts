import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { ChatEventsModule } from '../../common/services/chat-events/chat-events.module';
import { OauthJwtGuard } from '../../common/guards/oauth-jwt/oauth-jwt.guard';
import { PrismaService } from '../../core/services/prisma/prisma.service';
import { SettingService } from '../../core/services/setting/setting.service';
import { ConversationsModule } from '../conversations/conversations.module';
import { TopicsController } from './topics.controller';
import { TopicsService } from './topics.service';

@Module({
  imports: [JwtModule.register({}), ChatEventsModule, ConversationsModule],
  controllers: [TopicsController],
  providers: [TopicsService, PrismaService, SettingService, OauthJwtGuard],
})
export class TopicsModule {}
