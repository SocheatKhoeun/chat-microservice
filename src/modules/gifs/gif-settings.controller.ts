import { Body, Controller, Get, Put, UseGuards } from '@nestjs/common';
import { ApiBasicAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { OauthGuard } from '../../common/guards/oauth/oauth.guard';
import { GifService } from './gif.service';
import type { GifSettingsInput } from './gif.service';

/**
 * messages-telegram P3, T2: the GIF provider and its key, written by the trusted client only (Basic client id +
 * secret, with its IP allow-list): the OMS Settings page where the CEO types the key. The key is never returned.
 */
@ApiTags('GIF settings (trusted client)')
@ApiBasicAuth()
@UseGuards(OauthGuard)
@Controller('v1/server/gif-settings')
export class GifSettingsController {
  constructor(private readonly gifs: GifService) {}

  @Get()
  @ApiOperation({
    summary:
      'Provider, whether a key is stored, whether CHAT_GIF_PROXY is on. Never the key.',
  })
  status() {
    return this.gifs.settingsStatus();
  }

  @Put()
  @ApiOperation({
    summary:
      'Set the provider and a new key (api_key), or remove the key (clear_key: true).',
  })
  put(@Body() body: GifSettingsInput) {
    return this.gifs.putSettings(body ?? {});
  }
}
