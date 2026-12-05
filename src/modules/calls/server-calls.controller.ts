import { Controller, Get, Query, UseGuards } from '@nestjs/common';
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
import { AuditCallListDto, AuditCallsQueryDto } from './calls.model';
import { CallsService } from './calls.service';

/**
 * Calls C1 (CEO T8 Yes, calls D3: metadata kept, never media): the OMS api reads call metadata for its audit page
 * (super admin and organization admins; the api applies those rules). Trusted client only (Basic client id + secret,
 * its IP allow-list); a user token never can. Only calls whose caller is a user of this client. 404 unless CHAT_CALLS=on.
 */
@ApiTags('Calls audit (trusted client)')
@ApiBasicAuth()
@UseGuards(OauthGuard)
@Controller('v1/server')
export class ServerCallsController {
  constructor(private readonly callsService: CallsService) {}

  @Get('calls')
  @ApiOperation({
    summary:
      'Call metadata (who, type, outcome, times), newest first, by start time; at most 366 days a query.',
  })
  @ApiOkResponse({ type: AuditCallListDto })
  @ApiNotFoundResponse({ description: 'CHAT_CALLS is off.' })
  list(
    @CurrentOauthClient() client: oauth_clients,
    @Query() query: AuditCallsQueryDto,
  ): Promise<AuditCallListDto> {
    return this.callsService.listForAudit(client.id, query);
  }
}
