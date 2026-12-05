import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { PrismaService } from '../../core/services/prisma/prisma.service';
import { SettingService } from '../../core/services/setting/setting.service';
import { ChatEventsModule } from '../../common/services/chat-events/chat-events.module';
import { OauthJwtGuard } from '../../common/guards/oauth-jwt/oauth-jwt.guard';
import { OauthGuard } from '../../common/guards/oauth/oauth.guard';
import { CallMissedService } from '../../common/services/call-missed/call-missed.service';
import { BlocksModule } from '../blocks/blocks.module';
import { ConversationsModule } from '../conversations/conversations.module';
import { CallsController } from './calls.controller';
import { CallsService } from './calls.service';
import { ServerCallsController } from './server-calls.controller';

@Module({
  imports: [
    JwtModule.register({}),
    ConversationsModule,
    ChatEventsModule,
    BlocksModule,
  ],
  controllers: [CallsController, ServerCallsController],
  providers: [
    CallsService,
    PrismaService,
    SettingService,
    OauthJwtGuard,
    // calls C1: the trusted client's audit read and the missed-call notice to the api
    OauthGuard,
    CallMissedService,
  ],
  exports: [CallsService],
})
export class CallsModule {}
