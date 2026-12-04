import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { OauthJwtGuard } from '../../common/guards/oauth-jwt/oauth-jwt.guard';
import { OauthGuard } from '../../common/guards/oauth/oauth.guard';
import { PrismaService } from '../../core/services/prisma/prisma.service';
import { SettingService } from '../../core/services/setting/setting.service';
import { GifSettingsController } from './gif-settings.controller';
import { GifService } from './gif.service';
import { GifsController } from './gifs.controller';

@Module({
  imports: [JwtModule.register({})],
  controllers: [GifsController, GifSettingsController],
  providers: [
    PrismaService,
    SettingService,
    OauthJwtGuard,
    OauthGuard,
    {
      provide: GifService,
      useFactory: (prisma: PrismaService, settings: SettingService) =>
        new GifService(prisma, settings),
      inject: [PrismaService, SettingService],
    },
  ],
})
export class GifsModule {}
