import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { AuthModule } from './modules/auth/auth.module';
import { ProfileModule } from './modules/profile/profile.module';
import { ConversationsModule } from './modules/conversations/conversations.module';
import { MessagesModule } from './modules/messages/messages.module';
import { ChatModule } from './modules/chat/chat.module';
import { AttachmentsModule } from './modules/attachments/attachments.module';
import { BlocksModule } from './modules/blocks/blocks.module';
import { FoldersModule } from './modules/folders/folders.module';
import { TopicsModule } from './modules/topics/topics.module';
import { HealthModule } from './modules/health/health.module';
import { PersonalModule } from './modules/personal/personal.module';
import { GifsModule } from './modules/gifs/gifs.module';
import { DisappearingModule } from './modules/disappearing/disappearing.module';
import { GroupAdminModule } from './modules/group-admin/group-admin.module';
import { StickersModule } from './modules/stickers/stickers.module';
import { PrismaModule } from './core/services/prisma/prisma.module';
import { RequestLogMiddleware } from './common/middleware/request-log.middleware';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    PrismaModule,
    AuthModule,
    ProfileModule,
    ConversationsModule,
    // P2: before MessagesModule, whose DELETE/PATCH v1/conversations/:conversation_hash/:message_hash would
    // otherwise take DELETE v1/conversations/:hash/draft (Express matches routes in registration order)
    PersonalModule,
    MessagesModule,
    ChatModule,
    AttachmentsModule,
    BlocksModule,
    FoldersModule,
    TopicsModule,
    HealthModule,
    GifsModule,
    // T4: disappearing messages (CHAT_DISAPPEARING=on; the expiry job always runs)
    DisappearingModule,
    // P4e: group admin (CHAT_GROUP_ADMIN=on)
    GroupAdminModule,
    // messages-tg-t3-stickers (CHAT_STICKERS=on)
    StickersModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(RequestLogMiddleware).forRoutes('/');
  }
}
