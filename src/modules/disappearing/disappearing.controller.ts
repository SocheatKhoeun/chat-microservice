import {
  Body,
  Controller,
  HttpCode,
  Param,
  Post,
  Put,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBasicAuth,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import type { oauth_clients } from '../../../generated/prisma/client';
import { CurrentOauthClient } from '../../common/decorators/oauth-client.decorator';
import { OauthGuard } from '../../common/guards/oauth/oauth.guard';
import {
  DisappearingOffResultDto,
  DisappearingTimerDto,
  ServerDisappearingOffDto,
  ServerSetDisappearingDto,
} from './disappearing.model';
import { DisappearingService } from './disappearing.service';

/**
 * T4 disappearing messages (CEO Yes 2026-12-05): only the trusted client (OMS api, Basic client id + secret with its
 * IP allow-list) sets a timer, after OMS checked that both members' organizations turned the switch on. A user token
 * never can. 404 unless CHAT_DISAPPEARING=on.
 */
@ApiTags('Disappearing messages (trusted client)')
@ApiBasicAuth()
@UseGuards(OauthGuard)
@Controller('v1/server')
export class DisappearingController {
  constructor(private readonly disappearing: DisappearingService) {}

  @Put('conversations/:conversation_hash/disappearing')
  @ApiOperation({
    summary:
      'Set or clear a direct chat timer as a member (OMS api only; 400 DISAPPEARING_DIRECT_ONLY for a group).',
  })
  @ApiOkResponse({ type: DisappearingTimerDto })
  @ApiNotFoundResponse({
    description: 'Off, no such chat, or not a user of this client.',
  })
  set(
    @CurrentOauthClient() client: oauth_clients,
    @Param('conversation_hash') conversationHash: string,
    @Body() dto: ServerSetDisappearingDto,
  ): Promise<DisappearingTimerDto> {
    return this.disappearing.setTimer(
      client.id,
      conversationHash,
      dto.actor_id,
      dto.seconds ?? null,
    );
  }

  @Post('disappearing/off')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'An org turned its switch off: clear the timer of every direct chat with one of these users (idempotent; at most 500 a call).',
  })
  @ApiOkResponse({ type: DisappearingOffResultDto })
  off(
    @CurrentOauthClient() client: oauth_clients,
    @Body() dto: ServerDisappearingOffDto,
  ): Promise<DisappearingOffResultDto> {
    return this.disappearing.orgOff(client.id, dto.user_ids);
  }
}
