import { Injectable, NotFoundException } from '@nestjs/common';
import { ChatEventsService } from '../../common/services/chat-events/chat-events.service';
import { generateHash } from '../../common/utils/generate-hash.util';
import { runWithAdminLog } from '../../common/utils/group-admin';
import { PrismaService } from '../../core/services/prisma/prisma.service';
import { SettingService } from '../../core/services/setting/setting.service';
import { ConversationsService } from '../conversations/conversations.service';
import { MessageResponseDto } from '../messages/messages.model';
import {
  CreateTopicDto,
  GeneralTopicDto,
  TopicDto,
  TopicListResponseDto,
  TopicMessageResponseDto,
  UpdateTopicDto,
} from './topics.model';
import { STICKER_INCLUDE } from '../stickers/sticker-view';

@Injectable()
export class TopicsService {
  constructor(
    private readonly prismaService: PrismaService,
    private readonly settingService: SettingService,
    private readonly conversationsService: ConversationsService,
    private readonly chatEventsService: ChatEventsService,
  ) {}

  // A group's topics, most recent activity first, plus General (no topic)
  async listTopics(
    currentUserId: string,
    conversationHash: string,
  ): Promise<TopicListResponseDto> {
    const conversation = await this.conversationsService.assertMembership(
      conversationHash,
      currentUserId,
    );
    this.conversationsService.assertGroupType(conversation);

    const topics = await this.prismaService.conversation_topics.findMany({
      where: { conversation_id: conversation.id, status: 1 },
    });
    const topicIds = topics.map((topic) => topic.id);

    // Last message id and unread count per topic (null key = General)
    const [lastIds, unread] = await Promise.all([
      this.prismaService.messages.groupBy({
        by: ['topic_id'],
        where: {
          conversation_id: conversation.id,
          OR: [{ topic_id: null }, { topic_id: { in: topicIds } }],
        },
        _max: { id: true },
      }),
      this.prismaService.messages.groupBy({
        by: ['topic_id'],
        where: {
          conversation_id: conversation.id,
          OR: [{ topic_id: null }, { topic_id: { in: topicIds } }],
          sender_id: { not: currentUserId },
          reads: { none: { user_id: currentUserId } },
        },
        _count: { _all: true },
      }),
    ]);

    const lastMessages = await this.prismaService.messages.findMany({
      where: { id: { in: lastIds.map((row) => row._max.id!) } },
      include: {
        replied_message: true,
        attachments: true,
        reactions: true,
        reads: true,
        deliveries: true,
        sticker: STICKER_INCLUDE,
      },
    });
    const baseUrl = await this.settingService.getFileBaseUrl(currentUserId);
    const lastByTopic = new Map(
      lastMessages.map((message) => [
        message.topic_id,
        new MessageResponseDto(message, baseUrl),
      ]),
    );
    const unreadByTopic = new Map(
      unread.map((row) => [row.topic_id, row._count._all]),
    );

    const data = topics
      .map(
        (topic) =>
          new TopicDto(
            topic,
            lastByTopic.get(topic.id) ?? null,
            unreadByTopic.get(topic.id) ?? 0,
          ),
      )
      .sort(
        (a, b) =>
          (b.last_message?.id ?? 0) - (a.last_message?.id ?? 0) || b.id - a.id,
      );

    return new TopicListResponseDto(
      new GeneralTopicDto(
        lastByTopic.get(null) ?? null,
        unreadByTopic.get(null) ?? 0,
      ),
      data,
    );
  }

  async createTopic(
    currentUserId: string,
    conversationHash: string,
    dto: CreateTopicDto,
  ): Promise<TopicDto> {
    const conversation = await this.conversationsService.assertMembership(
      conversationHash,
      currentUserId,
    );
    this.conversationsService.assertGroupType(conversation);
    this.conversationsService.assertGroupRight(
      conversation,
      currentUserId,
      'manage_topics',
    );

    const topic = await runWithAdminLog(
      this.prismaService,
      (db) =>
        db.conversation_topics.create({
          data: {
            hash: generateHash(),
            conversation_id: conversation.id,
            name: dto.name,
            emoji: dto.emoji ?? null,
            created_by: currentUserId,
          },
        }),
      (t) => ({
        conversation_id: conversation.id,
        actor_id: currentUserId,
        action: 'topic_created',
        details: { topic_hash: t.hash, name: t.name },
      }),
    );

    const response = new TopicDto(topic, null, 0);
    this.broadcast(conversation, 'topic:created', {
      conversation_hash: conversation.hash,
      topic: response,
    });
    return response;
  }

  async updateTopic(
    currentUserId: string,
    conversationHash: string,
    topicHash: string,
    dto: UpdateTopicDto,
  ): Promise<TopicDto> {
    const conversation = await this.conversationsService.assertMembership(
      conversationHash,
      currentUserId,
    );
    this.conversationsService.assertGroupType(conversation);
    this.conversationsService.assertGroupRight(
      conversation,
      currentUserId,
      'manage_topics',
    );
    const topic = await this.findActiveTopic(conversation.id, topicHash);

    const updated = await runWithAdminLog(
      this.prismaService,
      (db) =>
        db.conversation_topics.update({
          where: { id: topic.id },
          data: { name: dto.name, emoji: dto.emoji, is_closed: dto.is_closed },
        }),
      (u) => ({
        conversation_id: conversation.id,
        actor_id: currentUserId,
        action: 'topic_updated',
        details: {
          topic_hash: topic.hash,
          old: {
            name: topic.name,
            emoji: topic.emoji,
            is_closed: topic.is_closed,
          },
          new: { name: u.name, emoji: u.emoji, is_closed: u.is_closed },
        },
      }),
    );

    const response = new TopicDto(updated, null, 0);
    this.broadcast(conversation, 'topic:updated', {
      conversation_hash: conversation.hash,
      topic: response,
    });
    return response;
  }

  // Soft delete: the topic and its messages disappear from every list
  async deleteTopic(
    currentUserId: string,
    conversationHash: string,
    topicHash: string,
  ): Promise<TopicMessageResponseDto> {
    const conversation = await this.conversationsService.assertMembership(
      conversationHash,
      currentUserId,
    );
    this.conversationsService.assertGroupType(conversation);
    this.conversationsService.assertGroupRight(
      conversation,
      currentUserId,
      'manage_topics',
    );
    const topic = await this.findActiveTopic(conversation.id, topicHash);

    await runWithAdminLog(
      this.prismaService,
      (db) =>
        db.conversation_topics.update({
          where: { id: topic.id },
          data: { status: 0 },
        }),
      () => ({
        conversation_id: conversation.id,
        actor_id: currentUserId,
        action: 'topic_deleted',
        details: { topic_hash: topic.hash, name: topic.name },
      }),
    );

    this.broadcast(conversation, 'topic:deleted', {
      conversation_hash: conversation.hash,
      topic_hash: topic.hash,
    });
    return new TopicMessageResponseDto('Topic deleted!||លុបប្រធានបទរួចរាល់!');
  }

  private async findActiveTopic(conversationId: number, topicHash: string) {
    const topic = await this.prismaService.conversation_topics.findFirst({
      where: { hash: topicHash, conversation_id: conversationId, status: 1 },
    });
    if (!topic)
      throw new NotFoundException('Topic not found!||រកមិនឃើញប្រធានបទ!');
    return topic;
  }

  // To every active member's devices and anyone viewing the conversation
  private broadcast(
    conversation: {
      hash: string;
      members: { user_id: string; left_at: Date | null }[];
    },
    event: string,
    payload: unknown,
  ): void {
    this.chatEventsService.safeBroadcast(() =>
      this.chatEventsService.broadcastToConversation(
        conversation.hash,
        conversation.members
          .filter((member) => !member.left_at)
          .map((member) => member.user_id),
        event,
        payload,
      ),
    );
  }
}
