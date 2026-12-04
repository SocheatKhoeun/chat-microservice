import {
  Body,
  Controller,
  NotFoundException,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBasicAuth,
  ApiCreatedResponse,
  ApiNotFoundResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import type { oauth_clients } from '../../../generated/prisma/client';
import { CurrentOauthClient } from '../../common/decorators/oauth-client.decorator';
import { OauthGuard } from '../../common/guards/oauth/oauth.guard';
import { PrismaService } from '../../core/services/prisma/prisma.service';
import { MessageResponseDto, ServerSendContactDto } from './messages.model';
import { MessagesService } from './messages.service';

/** P3j B25 (PM: flag-off until the web is ready): CHAT_CONTACT_CARD=on turns the route on; anything else = 404. */
export const contactCardEnabled = (
  env: NodeJS.ProcessEnv = process.env,
): boolean => env.CHAT_CONTACT_CARD?.trim().toLowerCase() === 'on';

/** The readable fallback older apps show for a contact message. */
export const CONTACT_FALLBACK = 'Contact||ទំនាក់ទំនង';

/**
 * P3j B25: share an officer contact. Only the trusted client (OMS api, Basic client id + secret) may post one, after
 * OMS checked that the sender may see that officer (their officer list scope); a user token never can, so no card
 * field ever comes from a client. Chat stores only the officer's chat id; each viewer's card is built by OMS. The
 * send goes through the normal send path: member-only (403), pending-request and block rules, the send rate limit,
 * message:new to the members.
 */
@ApiTags('Messages (trusted client)')
@ApiBasicAuth()
@UseGuards(OauthGuard)
@Controller('v1/server/conversations')
export class ContactCardController {
  constructor(
    private readonly messagesService: MessagesService,
    private readonly prismaService: PrismaService,
  ) {}

  @Post(':conversation_hash/contact')
  @ApiOperation({
    summary:
      'Share an officer contact as the sender (OMS api only; 404 unless CHAT_CONTACT_CARD=on).',
  })
  @ApiCreatedResponse({ type: MessageResponseDto })
  @ApiNotFoundResponse({
    description: 'Off, or the sender is not a user of this client.',
  })
  async share(
    @CurrentOauthClient() client: oauth_clients,
    @Param('conversation_hash') conversationHash: string,
    @Body() dto: ServerSendContactDto,
  ): Promise<MessageResponseDto> {
    if (!contactCardEnabled()) throw new NotFoundException();
    // a client posts only as its own users (same rule as the trusted request routes)
    const sender = await this.prismaService.users.findUnique({
      where: { id: dto.sender_id },
      select: { oauth_client_id: true },
    });
    if (!sender || sender.oauth_client_id !== client.id)
      throw new NotFoundException('User not found!||រកមិនឃើញអ្នកប្រើប្រាស់!');
    return this.messagesService.sendMessage(
      dto.sender_id,
      conversationHash,
      { content: CONTACT_FALLBACK },
      { contactUserId: dto.contact_user_id },
    );
  }
}
