import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { OauthJwtGuard } from '../../common/guards/oauth-jwt/oauth-jwt.guard';
import {
  DeleteMessageQueryDto,
  EditMessageDto,
  ForwardMessageDto,
  ListMessagesQueryDto,
  MediaCountsDto,
  MediaCountsQueryDto,
  MediaGalleryQueryDto,
  MessageDeliveryDto,
  MessageListResponseDto,
  MessageReactionDto,
  MessageResponseDto,
  ReactToMessageDto,
  RemoveReactionQueryDto,
  SearchMessagesQueryDto,
  ScheduleMessageDto,
  ScheduledMessageDto,
  ScheduledMessageListDto,
  SendMessageDto,
  UnreadMentionListDto,
} from './messages.model';
import { MessagesService } from './messages.service';
import { ScheduledMessagesService } from './scheduled-messages.service';
import { PollsService } from './polls.service';
import { MediaGalleryService } from './media-gallery.service';
import { CreatePollDto, PollDto, PollVoteDto } from './polls.model';

@ApiTags('Mobile - Messages')
@ApiBearerAuth()
@UseGuards(OauthJwtGuard)
@Controller('v1/conversations')
export class MessagesController {
  constructor(
    private readonly messagesService: MessagesService,
    private readonly scheduledMessages: ScheduledMessagesService,
    private readonly polls: PollsService,
    private readonly mediaGallery: MediaGalleryService,
  ) {}

  // P3d B23: polls and quizzes (the message itself is ordinary text with a poll field)
  @Post(':conversation_hash/polls')
  @ApiOperation({ summary: 'Post a poll or a quiz.' })
  @ApiCreatedResponse({ type: MessageResponseDto })
  createPoll(
    @Req() req: { user: { id: string } },
    @Param('conversation_hash') conversationHash: string,
    @Body() dto: CreatePollDto,
  ) {
    return this.polls.create(req.user.id, conversationHash, dto);
  }

  @Get(':conversation_hash/:message_hash/poll')
  @ApiOperation({
    summary: 'A poll as you may see it (counts after you vote).',
  })
  @ApiOkResponse({ type: PollDto })
  getPoll(
    @Req() req: { user: { id: string } },
    @Param('conversation_hash') conversationHash: string,
    @Param('message_hash') messageHash: string,
  ) {
    return this.polls.get(req.user.id, conversationHash, messageHash);
  }

  @Post(':conversation_hash/:message_hash/poll/vote')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Vote (once; several options only when the poll allows it).',
  })
  @ApiOkResponse({ type: PollDto })
  votePoll(
    @Req() req: { user: { id: string } },
    @Param('conversation_hash') conversationHash: string,
    @Param('message_hash') messageHash: string,
    @Body() dto: PollVoteDto,
  ) {
    return this.polls.vote(req.user.id, conversationHash, messageHash, dto);
  }

  @Delete(':conversation_hash/:message_hash/poll/vote')
  @ApiOperation({ summary: 'Take your vote back (open polls; never a quiz).' })
  @ApiOkResponse({ type: PollDto })
  retractPollVote(
    @Req() req: { user: { id: string } },
    @Param('conversation_hash') conversationHash: string,
    @Param('message_hash') messageHash: string,
  ) {
    return this.polls.retract(req.user.id, conversationHash, messageHash);
  }

  @Post(':conversation_hash/:message_hash/poll/close')
  @HttpCode(200)
  @ApiOperation({ summary: 'Close a poll (its maker or a group admin).' })
  @ApiOkResponse({ type: PollDto })
  closePoll(
    @Req() req: { user: { id: string } },
    @Param('conversation_hash') conversationHash: string,
    @Param('message_hash') messageHash: string,
  ) {
    return this.polls.close(req.user.id, conversationHash, messageHash);
  }

  // P3c B21: scheduled send. Declared before the :message_hash routes; only the sender sees their queue.
  @Get(':conversation_hash/scheduled')
  @ApiOperation({
    summary: 'Your scheduled messages in this conversation (only yours).',
  })
  @ApiOkResponse({ type: ScheduledMessageListDto })
  listScheduled(
    @Req() req: { user: { id: string } },
    @Param('conversation_hash') conversationHash: string,
  ) {
    return this.scheduledMessages.list(req.user.id, conversationHash);
  }

  @Post(':conversation_hash/scheduled')
  @ApiOperation({
    summary:
      'Schedule a message (send_at 10 s to 1 year ahead). Every send check runs now and again when it is sent.',
  })
  @ApiCreatedResponse({ type: ScheduledMessageDto })
  scheduleMessage(
    @Req() req: { user: { id: string } },
    @Param('conversation_hash') conversationHash: string,
    @Body() dto: ScheduleMessageDto,
  ) {
    return this.scheduledMessages.schedule(req.user.id, conversationHash, dto);
  }

  @Post(':conversation_hash/scheduled/:scheduled_hash/send')
  @ApiOperation({ summary: 'Send a scheduled (or failed) message now.' })
  @ApiCreatedResponse({ type: MessageResponseDto })
  sendScheduledNow(
    @Req() req: { user: { id: string } },
    @Param('conversation_hash') conversationHash: string,
    @Param('scheduled_hash') scheduledHash: string,
  ) {
    return this.scheduledMessages.sendNow(
      req.user.id,
      conversationHash,
      scheduledHash,
    );
  }

  @Delete(':conversation_hash/scheduled/:scheduled_hash')
  @HttpCode(204)
  @ApiOperation({
    summary: 'Cancel a scheduled message (or clear a failed one).',
  })
  @ApiNoContentResponse()
  @ApiNotFoundResponse()
  cancelScheduled(
    @Req() req: { user: { id: string } },
    @Param('conversation_hash') conversationHash: string,
    @Param('scheduled_hash') scheduledHash: string,
  ) {
    return this.scheduledMessages.cancel(
      req.user.id,
      conversationHash,
      scheduledHash,
    );
  }

  @Get('search/messages')
  @ApiOperation({
    summary: 'Search message content across every conversation you belong to.',
  })
  @ApiOkResponse({ type: MessageListResponseDto })
  searchAllConversations(
    @Req() req: any,
    @Query() query: SearchMessagesQueryDto,
  ) {
    return this.messagesService.searchAllConversations(req.user.id, query);
  }

  @Get(':conversation_hash/search')
  @ApiOperation({
    summary: 'Search message content within one conversation.',
  })
  @ApiOkResponse({ type: MessageListResponseDto })
  @ApiNotFoundResponse({ description: 'The conversation does not exist.' })
  searchInConversation(
    @Req() req: any,
    @Param('conversation_hash') conversationHash: string,
    @Query() query: SearchMessagesQueryDto,
  ) {
    return this.messagesService.searchInConversation(
      req.user.id,
      conversationHash,
      query,
    );
  }

  @Get(':conversation_hash/mentions')
  @ApiOperation({
    summary:
      'Pb1: your unread mentions in a conversation, oldest first (at most 100), for "next @". topic_hash narrows to one topic.',
  })
  @ApiOkResponse({ type: UnreadMentionListDto })
  @ApiNotFoundResponse({ description: 'The conversation does not exist.' })
  listUnreadMentions(
    @Req() req: any,
    @Param('conversation_hash') conversationHash: string,
    @Query('topic_hash') topicHash?: string,
  ) {
    return this.messagesService.listUnreadMentions(
      req.user.id,
      conversationHash,
      typeof topicHash === 'string' && topicHash
        ? topicHash.slice(0, 64)
        : undefined,
    );
  }

  // P3f C15: shared media, files, voice, audio and links (the chat's "Shared media" tabs)
  @Get(':conversation_hash/media/counts')
  @ApiOperation({
    summary:
      'P3f: how many photos/videos, files, voice notes and audio files the conversation holds (links are not counted).',
  })
  @ApiOkResponse({ type: MediaCountsDto })
  @ApiNotFoundResponse({ description: 'The conversation does not exist.' })
  mediaCounts(
    @Req() req: { user: { id: string } },
    @Param('conversation_hash') conversationHash: string,
    @Query() query: MediaCountsQueryDto,
  ) {
    return this.mediaGallery.counts(
      req.user.id,
      conversationHash,
      query.topic_hash,
    );
  }

  @Get(':conversation_hash/media')
  @ApiOperation({
    summary:
      'P3f: messages with media, files, voice notes, audio or links, newest first (one row per message; show its attachments of the asked kind).',
  })
  @ApiOkResponse({ type: MessageListResponseDto })
  @ApiNotFoundResponse({ description: 'The conversation does not exist.' })
  async listMedia(
    @Req() req: { user: { id: string } },
    @Param('conversation_hash') conversationHash: string,
    @Query() query: MediaGalleryQueryDto,
  ) {
    const userId = req.user.id;
    // a link may sit in a poll's fallback text: show the poll as this viewer may see it
    return this.polls.withViews(
      userId,
      await this.mediaGallery.list(userId, conversationHash, query),
    );
  }

  @Get(':conversation_hash/pinned')
  @ApiOperation({
    summary:
      "List a conversation's pinned messages (most recently pinned first).",
  })
  @ApiOkResponse({ type: MessageListResponseDto })
  @ApiNotFoundResponse({ description: 'The conversation does not exist.' })
  listPinned(
    @Req() req: any,
    @Param('conversation_hash') conversationHash: string,
  ) {
    return this.messagesService.listPinnedMessages(
      req.user.id,
      conversationHash,
    );
  }

  @Get(':conversation_hash')
  @ApiOperation({ summary: 'List messages in a conversation (newest first).' })
  @ApiOkResponse({ type: MessageListResponseDto })
  @ApiNotFoundResponse({ description: 'The conversation does not exist.' })
  async listMessages(
    @Req() req: { user: { id: string } },
    @Param('conversation_hash') conversationHash: string,
    @Query() query: ListMessagesQueryDto,
  ) {
    const userId = req.user.id;
    // P3d: each poll in the page as this viewer may see it
    return this.polls.withViews(
      userId,
      await this.messagesService.listMessages(userId, conversationHash, query),
    );
  }

  @Post(':conversation_hash')
  @ApiOperation({ summary: 'Send a message in a conversation.' })
  @ApiCreatedResponse({ type: MessageResponseDto })
  sendMessage(
    @Req() req: any,
    @Param('conversation_hash') conversationHash: string,
    @Body() dto: SendMessageDto,
  ) {
    return this.messagesService.sendMessage(req.user.id, conversationHash, dto);
  }

  @Patch(':conversation_hash/:message_hash')
  @ApiOperation({ summary: 'Edit your own message.' })
  @ApiOkResponse({ type: MessageResponseDto })
  editMessage(
    @Req() req: any,
    @Param('conversation_hash') conversationHash: string,
    @Param('message_hash') messageHash: string,
    @Body() dto: EditMessageDto,
  ) {
    return this.messagesService.editMessage(
      req.user.id,
      conversationHash,
      messageHash,
      dto,
    );
  }

  @Delete(':conversation_hash/:message_hash')
  @HttpCode(204)
  @ApiOperation({
    summary:
      'Delete (unsend) your own message; with ?for=me, hide any message for you only (P3a).',
  })
  @ApiNoContentResponse()
  deleteMessage(
    @Req() req: any,
    @Param('conversation_hash') conversationHash: string,
    @Param('message_hash') messageHash: string,
    @Query() query: DeleteMessageQueryDto,
  ) {
    const userId = req.user.id as string;
    if (query.for === 'me')
      return this.messagesService.hideMessage(
        userId,
        conversationHash,
        messageHash,
      );
    return this.messagesService.deleteMessage(
      userId,
      conversationHash,
      messageHash,
    );
  }

  @Post(':conversation_hash/:message_hash/forward')
  @ApiOperation({
    summary: 'Forward a message into another conversation you belong to.',
  })
  @ApiCreatedResponse({ type: MessageResponseDto })
  forwardMessage(
    @Req() req: any,
    @Param('conversation_hash') conversationHash: string,
    @Param('message_hash') messageHash: string,
    @Body() dto: ForwardMessageDto,
  ) {
    return this.messagesService.forwardMessage(
      req.user.id,
      conversationHash,
      messageHash,
      dto,
    );
  }

  @Post(':conversation_hash/:message_hash/delivered')
  @ApiOperation({
    summary:
      "Ack that this message reached you (Messenger's single-check ✓). Idempotent.",
  })
  @ApiOkResponse({ type: MessageDeliveryDto })
  markDelivered(
    @Req() req: any,
    @Param('conversation_hash') conversationHash: string,
    @Param('message_hash') messageHash: string,
  ) {
    return this.messagesService.markDelivered(
      req.user.id,
      conversationHash,
      messageHash,
    );
  }

  @Post(':conversation_hash/:message_hash/pin')
  @ApiOperation({
    summary:
      'Pin a message in its conversation. Any active member can pin/unpin.',
  })
  @ApiOkResponse({ type: MessageResponseDto })
  pin(
    @Req() req: any,
    @Param('conversation_hash') conversationHash: string,
    @Param('message_hash') messageHash: string,
  ) {
    return this.messagesService.pinMessage(
      req.user.id,
      conversationHash,
      messageHash,
    );
  }

  @Delete(':conversation_hash/:message_hash/pin')
  @HttpCode(204)
  @ApiOperation({ summary: 'Unpin a message.' })
  @ApiNoContentResponse()
  unpin(
    @Req() req: any,
    @Param('conversation_hash') conversationHash: string,
    @Param('message_hash') messageHash: string,
  ) {
    return this.messagesService.unpinMessage(
      req.user.id,
      conversationHash,
      messageHash,
    );
  }

  @Post(':conversation_hash/:message_hash/reactions')
  @ApiOperation({
    summary:
      'React to a message. Replaces your reactions on it, or with add=true adds this one (P3a).',
  })
  @ApiOkResponse({ type: MessageReactionDto })
  react(
    @Req() req: any,
    @Param('conversation_hash') conversationHash: string,
    @Param('message_hash') messageHash: string,
    @Body() dto: ReactToMessageDto,
  ) {
    return this.messagesService.reactToMessage(
      req.user.id,
      conversationHash,
      messageHash,
      dto,
    );
  }

  @Delete(':conversation_hash/:message_hash/reactions')
  @HttpCode(204)
  @ApiOperation({
    summary:
      'Remove your reactions from a message; with ?reaction=<emoji>, only that one (P3a).',
  })
  @ApiNoContentResponse()
  unreact(
    @Req() req: any,
    @Param('conversation_hash') conversationHash: string,
    @Param('message_hash') messageHash: string,
    @Query() query: RemoveReactionQueryDto,
  ) {
    return this.messagesService.removeReaction(
      req.user.id,
      conversationHash,
      messageHash,
      query.reaction,
    );
  }
}
