import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { ChatEventsModule } from '../../common/services/chat-events/chat-events.module';
import { OauthJwtGuard } from '../../common/guards/oauth-jwt/oauth-jwt.guard';
import { PrismaService } from '../../core/services/prisma/prisma.service';
import { SettingService } from '../../core/services/setting/setting.service';
import { ConversationsModule } from '../conversations/conversations.module';
import { MessagesModule } from '../messages/messages.module';
import { FoldersController } from './folders.controller';
import { FoldersService } from './folders.service';

@Module({
  imports: [
    JwtModule.register({}),
    ChatEventsModule,
    ConversationsModule,
    MessagesModule,
  ],
  controllers: [FoldersController],
  providers: [FoldersService, PrismaService, SettingService, OauthJwtGuard],
  exports: [FoldersService],
})
export class FoldersModule {}
