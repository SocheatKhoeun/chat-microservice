import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { OauthJwtGuard } from '../../common/guards/oauth-jwt/oauth-jwt.guard';
import {
  CreateTopicDto,
  TopicDto,
  TopicListResponseDto,
  TopicMessageResponseDto,
  UpdateTopicDto,
} from './topics.model';
import { TopicsService } from './topics.service';

@ApiTags('Mobile - Topics')
@ApiBearerAuth()
@UseGuards(OauthJwtGuard)
@Controller('v1/conversations')
export class TopicsController {
  constructor(private readonly topicsService: TopicsService) {}

  @Get(':conversation_hash/topics')
  @ApiOperation({ summary: "List a group's topics." })
  @ApiOkResponse({ type: TopicListResponseDto })
  listTopics(
    @Req() req: any,
    @Param('conversation_hash') conversationHash: string,
  ) {
    return this.topicsService.listTopics(req.user.id, conversationHash);
  }

  @Post(':conversation_hash/topics')
  @ApiOperation({ summary: 'Create a topic.' })
  @ApiCreatedResponse({ type: TopicDto })
  createTopic(
    @Req() req: any,
    @Param('conversation_hash') conversationHash: string,
    @Body() dto: CreateTopicDto,
  ) {
    return this.topicsService.createTopic(req.user.id, conversationHash, dto);
  }

  @Patch(':conversation_hash/topics/:topic_hash')
  @ApiOperation({ summary: 'Update a topic.' })
  @ApiOkResponse({ type: TopicDto })
  updateTopic(
    @Req() req: any,
    @Param('conversation_hash') conversationHash: string,
    @Param('topic_hash') topicHash: string,
    @Body() dto: UpdateTopicDto,
  ) {
    return this.topicsService.updateTopic(
      req.user.id,
      conversationHash,
      topicHash,
      dto,
    );
  }

  @Delete(':conversation_hash/topics/:topic_hash')
  @ApiOperation({ summary: 'Delete a topic.' })
  @ApiOkResponse({ type: TopicMessageResponseDto })
  deleteTopic(
    @Req() req: any,
    @Param('conversation_hash') conversationHash: string,
    @Param('topic_hash') topicHash: string,
  ) {
    return this.topicsService.deleteTopic(
      req.user.id,
      conversationHash,
      topicHash,
    );
  }
}
