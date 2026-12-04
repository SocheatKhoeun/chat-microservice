import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../core/services/prisma/prisma.service';
import { SettingService } from '../../core/services/setting/setting.service';
import { ChatEventsService } from '../../common/services/chat-events/chat-events.service';
import { chatRateLimiter } from '../../common/services/rate-limit/rate-limit';
import {
  decryptMessageContent,
  encryptMessageContent,
} from '../../common/utils/message-crypto.util';
import { isUniqueConstraintViolation } from '../../common/utils/prisma-error.util';
import { ConversationsService } from '../conversations/conversations.service';
import { MessageResponseDto } from '../messages/messages.model';
import {
  DRAFTS_LIST_MAX,
  DraftDto,
  DraftListResponseDto,
  DraftSummaryDto,
  PutDraftDto,
  SaveResultDto,
  SavedItemDto,
  SavedListQueryDto,
  SavedListResponseDto,
  draftPreview,
} from './personal.model';
import { STICKER_INCLUDE } from '../stickers/sticker-view';

/** topic_id 0 = the conversation itself (no topic): keeps the (user, conversation, topic) key unique. */
const NO_TOPIC = 0;

const MESSAGE_INCLUDE = {
  replied_message: true,
  attachments: true,
  reactions: true,
  reads: true,
  deliveries: true,
  mentions: true,
  sticker: STICKER_INCLUDE,
} as const;

/**
 * P2 (messages-telegram, CEO Yes D1-D5): Saved messages and Drafts, both private to the user.
 * Saving needs current membership; the saved list shows only messages that still exist in conversations the user
 * is still a member of. Drafts are encrypted at rest like messages and synced to the user's other devices
 * through `draft:updated` on their own socket room.
 */
@Injectable()
export class PersonalService {
  constructor(
    private readonly prismaService: PrismaService,
    private readonly settingService: SettingService,
    private readonly conversationsService: ConversationsService,
    private readonly chatEventsService: ChatEventsService,
  ) {}

  async save(
    userId: string,
    conversationHash: string,
    messageHash: string,
  ): Promise<SaveResultDto> {
    chatRateLimiter.assert('personal', userId);
    const conversation = await this.conversationsService.assertMembership(
      conversationHash,
      userId,
    );
    const message = await this.findMessage(conversation.id, messageHash);
    try {
      await this.prismaService.message_saves.create({
        data: { user_id: userId, message_id: message.id },
      });
    } catch (e) {
      if (!isUniqueConstraintViolation(e)) throw e; // saved twice: still saved
    }
    return { saved: true, message_hash: messageHash };
  }

  /** Unsaving needs no membership: a user who left can still clear a bookmark. */
  async unsave(userId: string, messageHash: string): Promise<void> {
    chatRateLimiter.assert('personal', userId);
    await this.prismaService.message_saves.deleteMany({
      where: { user_id: userId, message: { hash: messageHash } },
    });
  }

  async listSaved(
    userId: string,
    query: SavedListQueryDto,
  ): Promise<SavedListResponseDto> {
    const limit = query.limit ?? 20;
    const rows = await this.prismaService.message_saves.findMany({
      where: {
        user_id: userId,
        ...(query.cursor ? { id: { lt: query.cursor } } : {}),
        message: {
          deleted_at: null,
          conversation: {
            members: { some: { user_id: userId, left_at: null } },
          },
        },
      },
      include: {
        message: {
          include: {
            ...MESSAGE_INCLUDE,
            conversation: { select: { hash: true } },
          },
        },
      },
      orderBy: { id: 'desc' },
      take: limit,
    });
    const baseUrl = await this.settingService.getFileBaseUrl(userId);
    return new SavedListResponseDto({
      data: rows.map(
        (r) =>
          new SavedItemDto({
            saved_id: r.id,
            saved_at: r.created_at,
            conversation_hash: r.message.conversation.hash,
            message: new MessageResponseDto(r.message, baseUrl),
          }),
      ),
      next_cursor: rows.length === limit ? rows[rows.length - 1].id : null,
    });
  }

  async getDraft(
    userId: string,
    conversationHash: string,
    topicHash?: string,
  ): Promise<DraftDto | null> {
    const conversation = await this.conversationsService.assertMembership(
      conversationHash,
      userId,
    );
    const topicId = await this.topicId(conversation.id, topicHash);
    const row = await this.prismaService.conversation_drafts.findUnique({
      where: {
        user_id_conversation_id_topic_id: {
          user_id: userId,
          conversation_id: conversation.id,
          topic_id: topicId,
        },
      },
    });
    if (!row) return null;
    return new DraftDto({
      conversation_hash: conversation.hash,
      topic_hash: topicId === NO_TOPIC ? null : (topicHash ?? null),
      text: this.decrypt(row),
      reply_to_message_hash: await this.messageHash(row.reply_to_message_id),
      updated_at: row.updated_at,
    });
  }

  /** Blank text deletes the draft (the composer was cleared). */
  async putDraft(
    userId: string,
    conversationHash: string,
    dto: PutDraftDto,
  ): Promise<DraftDto | null> {
    chatRateLimiter.assert('personal', userId);
    const conversation = await this.conversationsService.assertMembership(
      conversationHash,
      userId,
    );
    const topicId = await this.topicId(conversation.id, dto.topic_hash);
    const topicHash = topicId === NO_TOPIC ? null : dto.topic_hash!;
    const key = {
      user_id: userId,
      conversation_id: conversation.id,
      topic_id: topicId,
    };

    if (!dto.text.trim()) {
      await this.prismaService.conversation_drafts.deleteMany({ where: key });
      this.notify(userId, conversation.hash, topicHash, null);
      return null;
    }

    const replyTo = dto.reply_to_message_hash
      ? await this.findMessage(conversation.id, dto.reply_to_message_hash)
      : null;
    const enc = encryptMessageContent(dto.text);
    const data = {
      draft_content: enc.message_conent!,
      draft_key: enc.message_key!,
      reply_to_message_id: replyTo?.id ?? null,
    };
    const row = await this.prismaService.conversation_drafts.upsert({
      where: { user_id_conversation_id_topic_id: key },
      create: { ...key, ...data },
      update: data,
    });
    const draft = new DraftDto({
      conversation_hash: conversation.hash,
      topic_hash: topicHash,
      text: dto.text,
      reply_to_message_hash: replyTo ? dto.reply_to_message_hash! : null,
      updated_at: row.updated_at,
    });
    this.notify(userId, conversation.hash, topicHash, draft);
    return draft;
  }

  async deleteDraft(
    userId: string,
    conversationHash: string,
    topicHash?: string,
  ): Promise<void> {
    chatRateLimiter.assert('personal', userId);
    const conversation = await this.conversationsService.assertMembership(
      conversationHash,
      userId,
    );
    const topicId = await this.topicId(conversation.id, topicHash);
    await this.prismaService.conversation_drafts.deleteMany({
      where: {
        user_id: userId,
        conversation_id: conversation.id,
        topic_id: topicId,
      },
    });
    this.notify(
      userId,
      conversation.hash,
      topicId === NO_TOPIC ? null : topicHash!,
      null,
    );
  }

  /** Every draft of the user's current conversations, newest first, as previews for the list. */
  async listDrafts(userId: string): Promise<DraftListResponseDto> {
    const rows = await this.prismaService.conversation_drafts.findMany({
      where: {
        user_id: userId,
        conversation: {
          members: { some: { user_id: userId, left_at: null } },
        },
      },
      include: { conversation: { select: { hash: true } } },
      orderBy: { updated_at: 'desc' },
      take: DRAFTS_LIST_MAX,
    });
    const topicIds = [
      ...new Set(rows.map((r) => r.topic_id).filter((t) => t !== NO_TOPIC)),
    ];
    const topics = topicIds.length
      ? await this.prismaService.conversation_topics.findMany({
          where: { id: { in: topicIds }, status: 1 },
          select: { id: true, hash: true },
        })
      : [];
    const topicHash = new Map(topics.map((t) => [t.id, t.hash]));
    const replyIds = rows
      .map((r) => r.reply_to_message_id)
      .filter((id): id is number => id !== null);
    const replies = replyIds.length
      ? await this.prismaService.messages.findMany({
          where: { id: { in: replyIds }, deleted_at: null },
          select: { id: true, hash: true },
        })
      : [];
    const replyHash = new Map(replies.map((m) => [m.id, m.hash]));

    return new DraftListResponseDto(
      rows
        // a draft in a deleted topic is not shown
        .filter((r) => r.topic_id === NO_TOPIC || topicHash.has(r.topic_id))
        .map(
          (r) =>
            new DraftSummaryDto({
              conversation_hash: r.conversation.hash,
              topic_hash:
                r.topic_id === NO_TOPIC ? null : topicHash.get(r.topic_id)!,
              preview: draftPreview(this.decrypt(r)),
              reply_to_message_hash: r.reply_to_message_id
                ? (replyHash.get(r.reply_to_message_id) ?? null)
                : null,
              updated_at: r.updated_at,
            }),
        ),
    );
  }

  private notify(
    userId: string,
    conversationHash: string,
    topicHash: string | null,
    draft: DraftDto | null,
  ): void {
    this.chatEventsService.safeBroadcast(() =>
      this.chatEventsService.notifyUser(userId, 'draft:updated', {
        conversation_hash: conversationHash,
        topic_hash: topicHash,
        deleted: draft === null,
        preview: draft ? draftPreview(draft.text) : null,
        reply_to_message_hash: draft?.reply_to_message_hash ?? null,
        updated_at: draft?.updated_at ?? new Date(),
      }),
    );
  }

  private decrypt(row: { draft_content: string; draft_key: string }): string {
    return (
      decryptMessageContent({
        message_conent: row.draft_content,
        message_key: row.draft_key,
      }) ?? ''
    );
  }

  private async topicId(
    conversationId: number,
    topicHash?: string,
  ): Promise<number> {
    if (!topicHash || topicHash === 'general') return NO_TOPIC;
    const topic = await this.prismaService.conversation_topics.findFirst({
      where: { hash: topicHash, conversation_id: conversationId, status: 1 },
      select: { id: true },
    });
    if (!topic)
      throw new NotFoundException('Topic not found!||រកមិនឃើញប្រធានបទ!');
    return topic.id;
  }

  private async findMessage(conversationId: number, messageHash: string) {
    const message = await this.prismaService.messages.findFirst({
      where: {
        hash: messageHash,
        conversation_id: conversationId,
        deleted_at: null,
      },
      select: { id: true },
    });
    if (!message)
      throw new NotFoundException('Message not found!||រកមិនឃើញសារ!');
    return message;
  }

  private async messageHash(id: number | null): Promise<string | null> {
    if (!id) return null;
    const m = await this.prismaService.messages.findFirst({
      where: { id, deleted_at: null },
      select: { hash: true },
    });
    return m?.hash ?? null;
  }
}
