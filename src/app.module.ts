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
import { RequestLogMiddleware } from './common/middleware/request-log.middleware';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    AuthModule,
    ProfileModule,
    ConversationsModule,
    MessagesModule,
    ChatModule,
    AttachmentsModule,
    BlocksModule,
    FoldersModule,
    TopicsModule,
    HealthModule,
    PersonalModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(RequestLogMiddleware).forRoutes('/');
  }
}
