import {
  Body,
  Controller,
  HttpCode,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { OauthJwtGuard } from '../../common/guards/oauth-jwt/oauth-jwt.guard';
import {
  ClearConversationDto,
  ClearConversationResultDto,
  ConversationClearService,
} from './conversation-clear.service';

/** P3h E3: clear history / delete chat (soft: messages are hidden per user, never removed). */
@ApiTags('Mobile - Conversations')
@ApiBearerAuth()
@UseGuards(OauthJwtGuard)
@Controller('v1/conversations')
export class ConversationClearController {
  constructor(private readonly clears: ConversationClearService) {}

  @Post(':conversation_hash/clear')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Clear the history: every message so far is hidden for you ("for": "both" in a direct chat hides it for the other person too). The chat stays in the list.',
  })
  @ApiOkResponse({ type: ClearConversationResultDto })
  @ApiBadRequestResponse({ description: '"both" in a group.' })
  clear(
    @Req() req: { user: { id: string } },
    @Param('conversation_hash') conversationHash: string,
    @Body() dto: ClearConversationDto,
  ) {
    return this.clears.run(req.user.id, conversationHash, 'clear', dto.for);
  }

  @Post(':conversation_hash/delete')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Delete a direct chat: its history is hidden and it leaves your list until a new message arrives ("for": "both" does it for the other person too). A group is left instead.',
  })
  @ApiOkResponse({ type: ClearConversationResultDto })
  @ApiBadRequestResponse({ description: 'A group chat.' })
  remove(
    @Req() req: { user: { id: string } },
    @Param('conversation_hash') conversationHash: string,
    @Body() dto: ClearConversationDto,
  ) {
    return this.clears.run(req.user.id, conversationHash, 'delete', dto.for);
  }
}
