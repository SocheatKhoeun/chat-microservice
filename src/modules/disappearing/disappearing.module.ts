import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { OauthGuard } from '../../common/guards/oauth/oauth.guard';
import { ChatEventsModule } from '../../common/services/chat-events/chat-events.module';
import { PrismaService } from '../../core/services/prisma/prisma.service';
import { SettingService } from '../../core/services/setting/setting.service';
import { AttachmentsService } from '../attachments/attachments.service';
import { DisappearingController } from './disappearing.controller';
import { DisappearingService } from './disappearing.service';

/** T4: disappearing messages (trusted timer routes + the expiry job). */
@Module({
  imports: [JwtModule.register({}), ChatEventsModule],
  controllers: [DisappearingController],
  providers: [
    DisappearingService,
    PrismaService,
    SettingService,
    OauthGuard,
    // removes an expired message's stored files
    AttachmentsService,
  ],
})
export class DisappearingModule {}
