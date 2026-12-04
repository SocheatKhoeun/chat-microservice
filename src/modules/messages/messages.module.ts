import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { PrismaService } from '../../core/services/prisma/prisma.service';
import { SettingService } from '../../core/services/setting/setting.service';
import { ChatEventsModule } from '../../common/services/chat-events/chat-events.module';
import { OauthJwtGuard } from '../../common/guards/oauth-jwt/oauth-jwt.guard';
import { ConversationsModule } from '../conversations/conversations.module';
import { BlocksModule } from '../blocks/blocks.module';
import { MessagesController } from './messages.controller';
import { MessagesService } from './messages.service';
import { ScheduledMessagesService } from './scheduled-messages.service';
import { PollsService } from './polls.service';
import { LinkPreviewService } from './link-preview.service';
import { LinkPreviewController } from './link-preview.controller';
import { ContactCardController } from './contact-card.controller';
import { OauthGuard } from '../../common/guards/oauth/oauth.guard';
import { MediaGalleryService } from './media-gallery.service';
import { MentionPushService } from '../../common/services/mention-push/mention-push.service';
import { AttachmentsService } from '../attachments/attachments.service';

@Module({
  imports: [
    JwtModule.register({}),
    ConversationsModule,
    ChatEventsModule,
    BlocksModule,
  ],
  // P3j: ContactCardController (trusted client, CHAT_CONTACT_CARD=on)
  controllers: [
    MessagesController,
    LinkPreviewController,
    ContactCardController,
  ],
  providers: [
    MessagesService,
    // P3c: scheduled send (queue + timer)
    ScheduledMessagesService,
    // P3d: polls and quizzes
    PollsService,
    // P3e: link previews (CHAT_LINK_PREVIEW=on)
    LinkPreviewService,
    // P3f: shared media / files / voice / audio / links
    MediaGalleryService,
    PrismaService,
    SettingService,
    OauthJwtGuard,
    OauthGuard,
    MentionPushService,
    // C4: reads a PDF's stored preview on send
    AttachmentsService,
  ],
  exports: [MessagesService],
})
export class MessagesModule {}
