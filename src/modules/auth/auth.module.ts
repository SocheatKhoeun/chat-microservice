import { ChatEventsModule } from '../../common/services/chat-events/chat-events.module';
import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { SettingService } from '../../core/services/setting/setting.service';
import { OauthGuard } from 'src/common/guards/oauth/oauth.guard';
import { LoginController } from './login/login.controller';
import { LoginService } from './login/login.service';

@Module({
  imports: [JwtModule.register({}), ChatEventsModule],
  controllers: [LoginController],
  providers: [LoginService, SettingService, OauthGuard],
  exports: [LoginService],
})
export class AuthModule {}
