import { Body, Controller, HttpCode, Post, UseGuards } from '@nestjs/common';
import {
  ApiBasicAuth,
  ApiCreatedResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import type { oauth_clients } from '../../../../generated/prisma/client';
import { CurrentOauthClient } from 'src/common/decorators/oauth-client.decorator';
import { OauthGuard } from 'src/common/guards/oauth/oauth.guard';
import {
  AccessTokenResponseDto,
  LoginDto,
  RevokeSessionDto,
} from './login.model';
import { ChatEventsService } from '../../../common/services/chat-events/chat-events.service';
import { LoginService } from './login.service';

@ApiTags('Auth')
@ApiBasicAuth()
@UseGuards(OauthGuard)
@Controller('v1/auth')
export class LoginController {
  constructor(
    private readonly loginService: LoginService,
    private readonly chatEvents: ChatEventsService,
  ) {}

  @Post('login')
  @ApiOperation({
    summary: 'Log in (or create) a user for the authenticated client.',
  })
  @ApiCreatedResponse({ type: AccessTokenResponseDto })
  login(@CurrentOauthClient() client: oauth_clients, @Body() dto: LoginDto) {
    return this.loginService.login(client.id, dto);
  }

  /**
   * P1b2: the OMS api calls this when an OMS session ends (logout, QR disconnect, re-issue), so the sockets of
   * that session close at once instead of at their next reconnect. Only this client's sockets of this user, and
   * only those carrying `sid` when it is given. 200 {ended}: how many sockets this instance's adapter ended.
   */
  @Post('sessions/revoke')
  @HttpCode(200)
  @ApiOperation({
    summary: "End a user's open sockets for this client (OMS session ended).",
  })
  async revoke(
    @CurrentOauthClient() client: oauth_clients,
    @Body() dto: RevokeSessionDto,
  ): Promise<{ ended: number }> {
    return {
      ended: await this.chatEvents.endSessions(dto.user_id, client.id, dto.sid),
    };
  }
}
