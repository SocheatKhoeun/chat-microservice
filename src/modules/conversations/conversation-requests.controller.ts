import { Body, Controller, Param, Post, UseGuards } from '@nestjs/common';
import {
  ApiBasicAuth,
  ApiCreatedResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import type { oauth_clients } from '../../../generated/prisma/client';
import { CurrentOauthClient } from 'src/common/decorators/oauth-client.decorator';
import { OauthGuard } from 'src/common/guards/oauth/oauth.guard';
import { ConversationResponseDto } from './conversations.model';
import { ConversationsService } from './conversations.service';
import {
  AcceptConversationRequestDto,
  OpenConversationRequestDto,
} from './conversation-requests.model';

/**
 * sec-oms-11b: chat requests are opened and accepted only by the trusted client (Basic client id + secret),
 * never with a user token, so a requester cannot accept its own request or add content while it is pending.
 */
@ApiTags('Conversation requests (trusted client)')
@ApiBasicAuth()
@UseGuards(OauthGuard)
@Controller('v1/server/conversation-requests')
export class ConversationRequestsController {
  constructor(private readonly conversationsService: ConversationsService) {}

  @Post()
  @ApiOperation({
    summary: 'Open (or re-open) a pending chat request with the fixed opener.',
  })
  @ApiCreatedResponse({ type: ConversationResponseDto })
  open(
    @CurrentOauthClient() client: oauth_clients,
    @Body() dto: OpenConversationRequestDto,
  ) {
    return this.conversationsService.openRequest(client.id, dto);
  }

  @Post(':conversation_hash/accept')
  @ApiOperation({
    summary: 'The receiver accepted: the requester may chat again.',
  })
  accept(
    @CurrentOauthClient() client: oauth_clients,
    @Param('conversation_hash') conversationHash: string,
    @Body() dto: AcceptConversationRequestDto,
  ) {
    return this.conversationsService.acceptRequest(
      client.id,
      conversationHash,
      dto.receiver_id,
    );
  }
}
