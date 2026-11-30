import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { OauthJwtGuard } from '../../common/guards/oauth-jwt/oauth-jwt.guard';
import {
  DraftDto,
  DraftListResponseDto,
  DraftTopicQueryDto,
  PutDraftDto,
  SaveResultDto,
  SavedListQueryDto,
  SavedListResponseDto,
} from './personal.model';
import { PersonalService } from './personal.service';

/** P2 (messages-telegram): Saved messages and Drafts, private to the signed-in user. */
@ApiTags('Mobile - Saved and drafts')
@ApiBearerAuth()
@UseGuards(OauthJwtGuard)
@Controller('v1')
export class PersonalController {
  constructor(private readonly personal: PersonalService) {}

  @Post('conversations/:conversation_hash/messages/:message_hash/save')
  @ApiOperation({ summary: 'Save (bookmark) a message; saving twice is fine.' })
  @ApiCreatedResponse({ type: SaveResultDto })
  save(
    @Req() req: any,
    @Param('conversation_hash') conversationHash: string,
    @Param('message_hash') messageHash: string,
  ) {
    return this.personal.save(req.user.id, conversationHash, messageHash);
  }

  @Delete('conversations/:conversation_hash/messages/:message_hash/save')
  @HttpCode(204)
  @ApiOperation({ summary: 'Remove a message from Saved.' })
  @ApiNoContentResponse()
  unsave(@Req() req: any, @Param('message_hash') messageHash: string) {
    return this.personal.unsave(req.user.id, messageHash);
  }

  @Get('saved')
  @ApiOperation({ summary: 'Your saved messages, newest save first.' })
  @ApiOkResponse({ type: SavedListResponseDto })
  listSaved(@Req() req: any, @Query() query: SavedListQueryDto) {
    return this.personal.listSaved(req.user.id, query);
  }

  @Get('drafts')
  @ApiOperation({
    summary:
      'Your drafts with a 100-character preview, for the conversation list.',
  })
  @ApiOkResponse({ type: DraftListResponseDto })
  listDrafts(@Req() req: any) {
    return this.personal.listDrafts(req.user.id);
  }

  @Get('conversations/:conversation_hash/draft')
  @ApiOperation({
    summary: 'Your full draft in a conversation (or topic); null when none.',
  })
  @ApiOkResponse({ type: DraftDto })
  getDraft(
    @Req() req: any,
    @Param('conversation_hash') conversationHash: string,
    @Query() query: DraftTopicQueryDto,
  ) {
    return this.personal.getDraft(
      req.user.id,
      conversationHash,
      query.topic_hash,
    );
  }

  @Put('conversations/:conversation_hash/draft')
  @ApiOperation({
    summary:
      'Save your draft (blank text deletes it); your other devices get draft:updated.',
  })
  @ApiOkResponse({ type: DraftDto })
  putDraft(
    @Req() req: any,
    @Param('conversation_hash') conversationHash: string,
    @Body() dto: PutDraftDto,
  ) {
    return this.personal.putDraft(req.user.id, conversationHash, dto);
  }

  @Delete('conversations/:conversation_hash/draft')
  @HttpCode(204)
  @ApiOperation({ summary: 'Delete your draft in a conversation (or topic).' })
  @ApiNoContentResponse()
  deleteDraft(
    @Req() req: any,
    @Param('conversation_hash') conversationHash: string,
    @Query() query: DraftTopicQueryDto,
  ) {
    return this.personal.deleteDraft(
      req.user.id,
      conversationHash,
      query.topic_hash,
    );
  }
}
