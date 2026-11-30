import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../core/services/prisma/prisma.service';
import { SettingService } from '../../core/services/setting/setting.service';
import { ChatEventsService } from '../../common/services/chat-events/chat-events.service';
import { generateHash } from '../../common/utils/generate-hash.util';
import {
  uploadProofKey,
  verifyUploadPath,
} from '../../common/utils/upload-proof.util';
import type { Prisma } from '../../../generated/prisma/client';
import {
  conversation_type,
  message_type,
  conversation_member_role,
} from '../../../generated/prisma/enums';
import { ConversationsService } from '../conversations/conversations.service';
import { BlocksService } from '../blocks/blocks.service';
import {
  EditMessageDto,
  ForwardMessageDto,
  ListMessagesQueryDto,
  MarkReadResultDto,
  MessageDeliveryDto,
  MessageListResponseDto,
  MessageReactionDto,
  MessageResponseDto,
  ReactToMessageDto,
  SearchMessagesQueryDto,
  SendMessageDto,
} from './messages.model';
import {
  decryptMessageContent,
  encryptMessageContent,
} from '../../common/utils/message-crypto.util';

@Injectable()
export class MessagesService {
  constructor(
    private readonly prismaService: PrismaService,
    private readonly settingService: SettingService,
    private readonly conversationsService: ConversationsService,
    private readonly chatEventsService: ChatEventsService,
    private readonly blocksService: BlocksService,
  ) {}

  async sendMessage(
    currentUserId: string,
    conversationHash: string,
    dto: SendMessageDto,
  ): Promise<MessageResponseDto> {
    if (!dto.content && !dto.attachments?.length)
      throw new BadRequestException(
        'A message needs content, an attachment, or both!||សារត្រូវការអត្ថបទ ឬឯកសារភ្ជាប់ណាមួយ!',
      );

    const conversation = await this.conversationsService.assertMembership(
      conversationHash,
      currentUserId,
    );
    // sec-oms-11b: a pending requester adds no content
    this.conversationsService.assertNotPendingRequester(
      conversation,
      currentUserId,
    );

    if (conversation.type === conversation_type.direct) {
      const otherMember = conversation.members.find(
        (member) => member.user_id !== currentUserId && !member.left_at,
      );
      if (otherMember)
        await this.blocksService.assertNotBlocked(
          currentUserId,
          otherMember.user_id,
        );
    }

    const topic =
      dto.topic_hash && dto.topic_hash !== 'general'
        ? await this.findActiveTopic(conversation.id, dto.topic_hash)
        : null;

    if (topic?.is_closed) {
      const member = conversation.members.find(
        (m) => m.user_id === currentUserId && !m.left_at,
      );
      if (
        member?.role !== conversation_member_role.owner &&
        member?.role !== conversation_member_role.admin
      )
        throw new ForbiddenException(
          'This topic is closed!||ប្រធានបទនេះត្រូវបានបិទ!',
        );
    }

    const repliedMessage = dto.replied_message_hash
      ? await this.assertRepliableMessage(
          conversation.id,
          dto.replied_message_hash,
        )
      : null;

    if (repliedMessage && repliedMessage.topic_id !== (topic?.id ?? null))
      throw new BadRequestException(
        'You can only reply to a message in the same topic!||អ្នកអាចឆ្លើយតបតែសារក្នុងប្រធានបទដូចគ្នាប៉ុណ្ណោះ!',
      );

    const attachments = await this.resolveAttachments(
      currentUserId,
      dto.attachments,
    );

    const created = await this.prismaService.messages.create({
      data: {
        hash: generateHash(),
        conversation_id: conversation.id,
        sender_id: currentUserId,
        type: dto.type ?? message_type.text,
        ...encryptMessageContent(dto.content),
        replied_message_id: repliedMessage?.id,
        topic_id: topic?.id ?? null,
        attachments: attachments.length ? { create: attachments } : undefined,
      },
      include: {
        replied_message: true,
        attachments: true,
        reactions: true,
        reads: true,
        deliveries: true,
      },
    });

    const baseUrl = await this.settingService.getFileBaseUrl(currentUserId);
    const response = new MessageResponseDto(created, baseUrl);
    this.broadcastToConversation(conversation, 'message:new', response);

    return response;
  }

  /**
   * P0c: every attachment must be this sender's own recent upload (the signed path from POST
   * v1/attachments/upload), used once. The stored url/type come from the proof; the client's type is ignored.
   */
  private async resolveAttachments(
    senderId: string,
    input: SendMessageDto['attachments'],
  ): Promise<{ file_url: string; file_type: string }[]> {
    if (!input?.length) return [];
    const key = uploadProofKey(await this.settingService.getSecret());
    const out: { file_url: string; file_type: string }[] = [];
    for (const a of input) {
      const r = verifyUploadPath(key, senderId, a?.file_url);
      if (!r.ok) {
        const body = {
          code: r.code,
          message:
            r.code === 'ATTACHMENT_NOT_YOURS'
              ? 'You can only attach files you uploaded yourself!||អ្នកអាចភ្ជាប់បានតែឯកសារដែលអ្នកបានផ្ទុកឡើងខ្លួនឯងប៉ុណ្ណោះ!'
              : r.code === 'ATTACHMENT_EXPIRED'
                ? 'This upload has expired; upload the file again!||ការផ្ទុកឡើងនេះផុតកំណត់ហើយ សូមផ្ទុកឡើងម្ដងទៀត!'
                : 'This is not a file uploaded to chat!||នេះមិនមែនជាឯកសារដែលបានផ្ទុកឡើងក្នុង chat ទេ!',
        };
        throw r.code === 'ATTACHMENT_NOT_YOURS'
          ? new ForbiddenException({ statusCode: 403, ...body })
          : new BadRequestException({ statusCode: 400, ...body });
      }
      out.push({ file_url: r.fileUrl, file_type: r.fileType });
    }
    const urls = out.map((a) => a.file_url);
    const used =
      new Set(urls).size !== urls.length ||
      (await this.prismaService.message_attachments.findFirst({
        where: { file_url: { in: urls } },
        select: { id: true },
      }));
    if (used)
      throw new ConflictException({
        statusCode: 409,
        code: 'ATTACHMENT_ALREADY_USED',
        message:
          'This upload is already attached to a message; upload the file again!||ឯកសារនេះបានភ្ជាប់ជាមួយសាររួចហើយ សូមផ្ទុកឡើងម្ដងទៀត!',
      });
    return out;
  }

  // topicHash: only that topic, or "general"; omit for the whole conversation
  async markConversationRead(
    currentUserId: string,
    conversationHash: string,
    topicHash?: string,
  ): Promise<MarkReadResultDto> {
    const conversation = await this.conversationsService.assertMembership(
      conversationHash,
      currentUserId,
    );
    const topicWhere = await this.topicWhere(conversation.id, topicHash);

    const unreadMessages = await this.prismaService.messages.findMany({
      where: {
        ...topicWhere,
        conversation_id: conversation.id,
        sender_id: { not: currentUserId },
        reads: { none: { user_id: currentUserId } },
      },
      select: { id: true },
      orderBy: { id: 'asc' },
    });

    if (unreadMessages.length > 0) {
      await this.prismaService.message_reads.createMany({
        data: unreadMessages.map(({ id }) => ({
          message_id: id,
          user_id: currentUserId,
        })),
        skipDuplicates: true,
      });

      await this.prismaService.message_deliveries.createMany({
        data: unreadMessages.map(({ id }) => ({
          message_id: id,
          user_id: currentUserId,
        })),
        skipDuplicates: true,
      });
    }

    const result = new MarkReadResultDto({
      conversation_hash: conversation.hash,
      read_count: unreadMessages.length,
      last_read_message_id:
        unreadMessages.length > 0
          ? unreadMessages[unreadMessages.length - 1].id
          : null,
      topic_hash: topicHash ?? null,
    });

    this.broadcastToConversation(conversation, 'message:read', {
      ...result,
      user_id: currentUserId,
      read_at: new Date().toISOString(),
    });

    return result;
  }

  async listMessages(
    currentUserId: string,
    conversationHash: string,
    query: ListMessagesQueryDto,
  ): Promise<MessageListResponseDto> {
    const conversation = await this.conversationsService.assertMembership(
      conversationHash,
      currentUserId,
    );

    const limit = query.limit ?? 20;
    const topicWhere = await this.topicWhere(conversation.id, query.topic_hash);

    const found = await this.prismaService.messages.findMany({
      where: {
        ...topicWhere,
        conversation_id: conversation.id,
        ...(query.cursor ? { id: { lt: query.cursor } } : {}),
      },
      include: {
        replied_message: true,
        attachments: true,
        reactions: true,
        reads: true,
        deliveries: true,
      },
      orderBy: { id: 'desc' },
      take: limit,
    });

    const next_cursor =
      found.length === limit ? found[found.length - 1].id : null;

    const baseUrl = await this.settingService.getFileBaseUrl(currentUserId);
    const data = found.map(
      (message) => new MessageResponseDto(message, baseUrl),
    );

    return new MessageListResponseDto({ data, next_cursor });
  }

  async searchInConversation(
    currentUserId: string,
    conversationHash: string,
    query: SearchMessagesQueryDto,
  ): Promise<MessageListResponseDto> {
    const conversation = await this.conversationsService.assertMembership(
      conversationHash,
      currentUserId,
    );

    return this.search(currentUserId, query, {
      conversation_id: conversation.id,
    });
  }

  async searchAllConversations(
    currentUserId: string,
    query: SearchMessagesQueryDto,
  ): Promise<MessageListResponseDto> {
    return this.search(currentUserId, query, {
      conversation: {
        members: { some: { user_id: currentUserId, left_at: null } },
      },
    });
  }

  // Content is encrypted, so matching happens here instead of in SQL.
  private async search(
    currentUserId: string,
    query: SearchMessagesQueryDto,
    scope: Prisma.messagesWhereInput,
  ): Promise<MessageListResponseDto> {
    const limit = query.limit ?? 20;
    const term = query.q.toLowerCase();

    const candidates = await this.prismaService.messages.findMany({
      where: {
        // skip messages in a deleted topic
        AND: [scope, { OR: [{ topic_id: null }, { topic: { status: 1 } }] }],
        deleted_at: null,
        message_conent: { not: null },
        ...(query.cursor ? { id: { lt: query.cursor } } : {}),
      },
      select: { id: true, message_conent: true, message_key: true },
      orderBy: { id: 'desc' },
    });

    const matchedIds = candidates
      .filter((message) =>
        decryptMessageContent(message)?.toLowerCase().includes(term),
      )
      .slice(0, limit)
      .map((message) => message.id);

    const found = await this.prismaService.messages.findMany({
      where: { id: { in: matchedIds } },
      include: {
        replied_message: true,
        attachments: true,
        reactions: true,
        reads: true,
        deliveries: true,
      },
      orderBy: { id: 'desc' },
    });

    const next_cursor =
      found.length === limit ? found[found.length - 1].id : null;

    const baseUrl = await this.settingService.getFileBaseUrl(currentUserId);
    const data = found.map(
      (message) => new MessageResponseDto(message, baseUrl),
    );

    return new MessageListResponseDto({ data, next_cursor });
  }

  async reactToMessage(
    currentUserId: string,
    conversationHash: string,
    messageHash: string,
    dto: ReactToMessageDto,
  ): Promise<MessageReactionDto> {
    const conversation = await this.conversationsService.assertMembership(
      conversationHash,
      currentUserId,
    );
    // sec-oms-11b: a pending requester adds no content
    this.conversationsService.assertNotPendingRequester(
      conversation,
      currentUserId,
    );
    const message = await this.getOwnedMessage(conversation.id, messageHash);

    if (message.deleted_at)
      throw new BadRequestException(
        'Cannot react to a deleted message!||មិនអាចធ្វើប្រតិកម្មចំពោះសារដែលបានលុបទេ!',
      );

    const reaction = await this.prismaService.message_reactions.upsert({
      where: {
        message_id_user_id: { message_id: message.id, user_id: currentUserId },
      },
      update: { reaction: dto.reaction },
      create: {
        hash: generateHash(),
        message_id: message.id,
        user_id: currentUserId,
        reaction: dto.reaction,
      },
    });

    this.broadcastToConversation(conversation, 'reaction:added', {
      conversation_hash: conversationHash,
      message_hash: messageHash,
      user_id: currentUserId,
      reaction: reaction.reaction,
    });

    return new MessageReactionDto(reaction);
  }

  async removeReaction(
    currentUserId: string,
    conversationHash: string,
    messageHash: string,
  ): Promise<void> {
    const conversation = await this.conversationsService.assertMembership(
      conversationHash,
      currentUserId,
    );
    const message = await this.getOwnedMessage(conversation.id, messageHash);

    const deleted = await this.prismaService.message_reactions.deleteMany({
      where: { message_id: message.id, user_id: currentUserId },
    });

    if (deleted.count === 0) return; // nothing to remove — idempotent, not an error

    this.broadcastToConversation(conversation, 'reaction:removed', {
      conversation_hash: conversationHash,
      message_hash: messageHash,
      user_id: currentUserId,
    });
  }

  async markDelivered(
    currentUserId: string,
    conversationHash: string,
    messageHash: string,
  ): Promise<MessageDeliveryDto> {
    const conversation = await this.conversationsService.assertMembership(
      conversationHash,
      currentUserId,
    );
    const message = await this.getOwnedMessage(conversation.id, messageHash);
    const delivery = await this.prismaService.message_deliveries.upsert({
      where: {
        message_id_user_id: { message_id: message.id, user_id: currentUserId },
      },
      update: {},
      create: { message_id: message.id, user_id: currentUserId },
    });

    this.broadcastToConversation(conversation, 'message:delivered', {
      conversation_hash: conversationHash,
      message_hash: messageHash,
      user_id: currentUserId,
      delivered_at: delivery.delivered_at,
    });

    return new MessageDeliveryDto(delivery);
  }

  async pinMessage(
    currentUserId: string,
    conversationHash: string,
    messageHash: string,
  ): Promise<MessageResponseDto> {
    const conversation = await this.conversationsService.assertMembership(
      conversationHash,
      currentUserId,
    );
    // sec-oms-11b: a pending requester adds no content
    this.conversationsService.assertNotPendingRequester(
      conversation,
      currentUserId,
    );
    const message = await this.getOwnedMessage(conversation.id, messageHash);

    if (message.deleted_at)
      throw new BadRequestException(
        'Cannot pin a deleted message!||មិនអាចខ្ទាស់សារដែលបានលុបទេ!',
      );

    const updated = await this.prismaService.messages.update({
      where: { id: message.id },
      data: {
        is_pinned: true,
        pinned_at: new Date(),
        pinned_by: currentUserId,
      },
      include: {
        replied_message: true,
        attachments: true,
        reactions: true,
        reads: true,
        deliveries: true,
      },
    });

    const baseUrl = await this.settingService.getFileBaseUrl(currentUserId);
    const response = new MessageResponseDto(updated, baseUrl);
    this.broadcastToConversation(conversation, 'message:pinned', response);

    return response;
  }

  async unpinMessage(
    currentUserId: string,
    conversationHash: string,
    messageHash: string,
  ): Promise<void> {
    const conversation = await this.conversationsService.assertMembership(
      conversationHash,
      currentUserId,
    );
    const message = await this.getOwnedMessage(conversation.id, messageHash);

    if (!message.is_pinned) return; // wasn't pinned — idempotent, not an error

    await this.prismaService.messages.update({
      where: { id: message.id },
      data: { is_pinned: false, pinned_at: null, pinned_by: null },
    });

    this.broadcastToConversation(conversation, 'message:unpinned', {
      conversation_hash: conversationHash,
      message_hash: messageHash,
      user_id: currentUserId,
    });
  }

  async listPinnedMessages(
    currentUserId: string,
    conversationHash: string,
  ): Promise<MessageListResponseDto> {
    const conversation = await this.conversationsService.assertMembership(
      conversationHash,
      currentUserId,
    );

    const found = await this.prismaService.messages.findMany({
      where: { conversation_id: conversation.id, is_pinned: true },
      include: {
        replied_message: true,
        attachments: true,
        reactions: true,
        reads: true,
        deliveries: true,
      },
      orderBy: { pinned_at: 'desc' },
      take: 100,
    });

    const baseUrl = await this.settingService.getFileBaseUrl(currentUserId);
    const data = found.map(
      (message) => new MessageResponseDto(message, baseUrl),
    );

    return new MessageListResponseDto({ data, next_cursor: null });
  }

  async editMessage(
    currentUserId: string,
    conversationHash: string,
    messageHash: string,
    dto: EditMessageDto,
  ): Promise<MessageResponseDto> {
    const conversation = await this.conversationsService.assertMembership(
      conversationHash,
      currentUserId,
    );
    // sec-oms-11b: a pending requester adds no content
    this.conversationsService.assertNotPendingRequester(
      conversation,
      currentUserId,
    );
    const message = await this.getOwnedMessage(conversation.id, messageHash);

    if (message.sender_id !== currentUserId)
      throw new ForbiddenException(
        'You can only edit your own messages!||អ្នកអាចកែសម្រួលបានតែសារផ្ទាល់ខ្លួនប៉ុណ្ណោះ!',
      );
    if (message.deleted_at)
      throw new BadRequestException(
        'Cannot edit a deleted message!||មិនអាចកែសម្រួលសារដែលបានលុបទេ!',
      );

    const updated = await this.prismaService.messages.update({
      where: { id: message.id },
      data: {
        ...encryptMessageContent(dto.content),
        edited_at: new Date(),
      },
      include: {
        replied_message: true,
        attachments: true,
        reactions: true,
        reads: true,
        deliveries: true,
      },
    });

    const baseUrl = await this.settingService.getFileBaseUrl(currentUserId);
    const response = new MessageResponseDto(updated, baseUrl);
    this.broadcastToConversation(conversation, 'message:edited', response);

    return response;
  }

  async deleteMessage(
    currentUserId: string,
    conversationHash: string,
    messageHash: string,
  ): Promise<void> {
    const conversation = await this.conversationsService.assertMembership(
      conversationHash,
      currentUserId,
    );
    const message = await this.getOwnedMessage(conversation.id, messageHash);

    if (message.sender_id !== currentUserId)
      throw new ForbiddenException(
        'You can only delete your own messages!||អ្នកអាចលុបបានតែសារផ្ទាល់ខ្លួនប៉ុណ្ណោះ!',
      );
    if (message.deleted_at) return; // already deleted — idempotent

    await this.prismaService.$transaction([
      this.prismaService.message_attachments.deleteMany({
        where: { message_id: message.id },
      }),
      this.prismaService.messages.update({
        where: { id: message.id },
        data: {
          message_conent: null,
          message_key: null,
          deleted_at: new Date(),
        },
      }),
    ]);

    this.broadcastToConversation(conversation, 'message:deleted', {
      conversation_hash: conversationHash,
      message_hash: messageHash,
    });
  }

  async forwardMessage(
    currentUserId: string,
    sourceConversationHash: string,
    messageHash: string,
    dto: ForwardMessageDto,
  ): Promise<MessageResponseDto> {
    const [sourceConversation, targetConversation] = await Promise.all([
      this.conversationsService.assertMembership(
        sourceConversationHash,
        currentUserId,
      ),
      this.conversationsService.assertMembership(
        dto.target_conversation_hash,
        currentUserId,
      ),
    ]);
    // sec-oms-11b: a pending requester adds no content
    this.conversationsService.assertNotPendingRequester(
      targetConversation,
      currentUserId,
    );

    const source = await this.getOwnedMessage(
      sourceConversation.id,
      messageHash,
    );

    if (source.deleted_at)
      throw new BadRequestException(
        'Cannot forward a deleted message!||មិនអាចបញ្ជូនសារដែលបានលុបបានទេ!',
      );

    // Always credit the original sender, even when forwarding a message
    // that was itself forwarded — this way forwards never chain.
    const originalSenderId = source.original_sender_id ?? source.sender_id;

    const created = await this.prismaService.messages.create({
      data: {
        hash: generateHash(),
        conversation_id: targetConversation.id,
        sender_id: currentUserId,
        type: source.type ?? message_type.text,
        message_conent: source.message_conent,
        message_key: source.message_key,
        original_sender_id: originalSenderId,
        attachments: source.attachments.length
          ? {
              create: source.attachments.map((a) => ({
                file_url: a.file_url,
                file_type: a.file_type,
              })),
            }
          : undefined,
      },
      include: {
        replied_message: true,
        attachments: true,
        reactions: true,
        reads: true,
        deliveries: true,
      },
    });

    const baseUrl = await this.settingService.getFileBaseUrl(currentUserId);
    const response = new MessageResponseDto(created, baseUrl);
    this.broadcastToConversation(targetConversation, 'message:new', response);

    return response;
  }

  private async getOwnedMessage(conversationId: number, messageHash: string) {
    const message = await this.prismaService.messages.findUnique({
      where: { hash: messageHash },
      include: {
        replied_message: true,
        attachments: true,
        reactions: true,
        reads: true,
        deliveries: true,
      },
    });

    if (!message || message.conversation_id !== conversationId)
      throw new NotFoundException(
        'Message not found in this conversation!||រកមិនឃើញសារនេះនៅក្នុងការសន្ទនានេះ!',
      );

    return message;
  }

  private async assertRepliableMessage(
    conversationId: number,
    messageHash: string,
  ) {
    const message = await this.prismaService.messages.findUnique({
      where: { hash: messageHash },
    });

    if (!message || message.conversation_id !== conversationId)
      throw new BadRequestException(
        'Replied message not found in this conversation!||រកមិនឃើញសារដែលឆ្លើយតបនៅក្នុងការសន្ទនានេះ!',
      );

    return message;
  }

  // Message filter for a topic: undefined = every visible message,
  // "general" = no topic, else that topic (404 if it isn't an active topic here)
  private async topicWhere(
    conversationId: number,
    topicHash?: string,
  ): Promise<Prisma.messagesWhereInput> {
    if (!topicHash)
      return { OR: [{ topic_id: null }, { topic: { status: 1 } }] };
    if (topicHash === 'general') return { topic_id: null };
    const topic = await this.findActiveTopic(conversationId, topicHash);
    return { topic_id: topic.id };
  }

  private async findActiveTopic(conversationId: number, topicHash: string) {
    const topic = await this.prismaService.conversation_topics.findFirst({
      where: { hash: topicHash, conversation_id: conversationId, status: 1 },
    });
    if (!topic)
      throw new NotFoundException('Topic not found!||រកមិនឃើញប្រធានបទ!');
    return topic;
  }

  private activeMemberIds(conversation: {
    members: { user_id: string; left_at: Date | null }[];
  }): string[] {
    return conversation.members
      .filter((member) => !member.left_at)
      .map((member) => member.user_id);
  }

  private broadcastToConversation(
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
        this.activeMemberIds(conversation),
        event,
        payload,
      ),
    );
  }
}
