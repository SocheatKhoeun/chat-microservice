import { Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '../../../generated/prisma/client';
import { PrismaService } from '../../core/services/prisma/prisma.service';
import { SettingService } from '../../core/services/setting/setting.service';
import { ConversationsService } from '../conversations/conversations.service';
import { chatRateLimiter } from '../../common/services/rate-limit/rate-limit';
import { decryptMessageContent } from '../../common/utils/message-crypto.util';
import {
  MediaCountsDto,
  MediaGalleryQueryDto,
  MediaKind,
  MessageListResponseDto,
  MessageResponseDto,
} from './messages.model';
import {
  POLL_INCLUDE,
  SEARCH_LIMIT_MAX,
  SEARCH_SCAN_MAX,
  notHiddenFor,
} from './messages.service';

/** P3f C15: which attachments each gallery tab shows (a voice note is an audio file with is_voice). */
export const MEDIA_KIND_WHERE: Record<
  Exclude<MediaKind, 'links'>,
  Prisma.message_attachmentsWhereInput
> = {
  media: { file_type: { in: ['image', 'video'] } },
  files: { file_type: 'file' },
  voice: { file_type: 'audio', is_voice: true },
  audio: { file_type: 'audio', is_voice: false },
};

/** An http(s) link in a message's text (the same rule the composer and P3e use: scheme first). */
const LINK_RE = /\bhttps?:\/\/[^\s<>"']+/i;

const MESSAGE_INCLUDE = {
  replied_message: true,
  attachments: true,
  reactions: true,
  reads: true,
  deliveries: true,
  mentions: true,
  poll: POLL_INCLUDE,
  link_preview: true,
} as const;

/**
 * P3f C15: a conversation's shared media, files, voice notes, audio and links (Telegram's "Shared media"),
 * newest first, one message per row (a message with three photos is one row; its attachments array holds all
 * of them, so the client shows the ones of the tab's kind). Same visibility as the message list: members only,
 * nothing hidden "for me", nothing deleted, nothing in a deleted topic; topic_hash narrows to one topic.
 * Content is encrypted, so the links tab decrypts like search does: at most SEARCH_SCAN_MAX rows per call.
 */
@Injectable()
export class MediaGalleryService {
  constructor(
    private readonly prismaService: PrismaService,
    private readonly settingService: SettingService,
    private readonly conversationsService: ConversationsService,
  ) {}

  async list(
    currentUserId: string,
    conversationHash: string,
    query: MediaGalleryQueryDto,
  ): Promise<MessageListResponseDto> {
    const conversation = await this.conversationsService.assertMembership(
      conversationHash,
      currentUserId,
    );
    const scope = await this.scope(
      conversation.id,
      currentUserId,
      query.topic_hash,
    );
    const limit = Math.min(query.limit ?? 30, 100);
    const older = query.cursor ? { id: { lt: query.cursor } } : {};

    if (query.type === 'links')
      return this.links(currentUserId, scope, older, query.limit);

    const found = await this.prismaService.messages.findMany({
      where: {
        AND: [scope, older],
        attachments: { some: MEDIA_KIND_WHERE[query.type] },
      },
      include: MESSAGE_INCLUDE,
      orderBy: { id: 'desc' },
      take: limit,
    });
    const next_cursor =
      found.length === limit ? found[found.length - 1].id : null;
    return this.page(currentUserId, found, next_cursor);
  }

  /** How many attachments of each kind the conversation holds (links are not counted: that needs a full decrypt). */
  async counts(
    currentUserId: string,
    conversationHash: string,
    topicHash?: string,
  ): Promise<MediaCountsDto> {
    const conversation = await this.conversationsService.assertMembership(
      conversationHash,
      currentUserId,
    );
    const scope = await this.scope(conversation.id, currentUserId, topicHash);
    const kinds = Object.keys(MEDIA_KIND_WHERE) as Exclude<
      MediaKind,
      'links'
    >[];
    const totals = await Promise.all(
      kinds.map((kind) =>
        this.prismaService.message_attachments.count({
          where: { ...MEDIA_KIND_WHERE[kind], message: scope },
        }),
      ),
    );
    return new MediaCountsDto(
      Object.fromEntries(kinds.map((k, i) => [k, totals[i]])) as Record<
        Exclude<MediaKind, 'links'>,
        number
      >,
    );
  }

  private async links(
    currentUserId: string,
    scope: Prisma.messagesWhereInput,
    older: Prisma.messagesWhereInput,
    requested?: number,
  ): Promise<MessageListResponseDto> {
    chatRateLimiter.assert('search', currentUserId);
    const limit = Math.min(requested ?? 20, SEARCH_LIMIT_MAX);
    const candidates = await this.prismaService.messages.findMany({
      where: {
        AND: [
          scope,
          older,
          {
            OR: [
              { message_conent: { not: null } },
              { link_preview: { isNot: null } },
            ],
          },
        ],
      },
      select: {
        id: true,
        message_conent: true,
        message_key: true,
        link_preview: { select: { id: true } },
      },
      orderBy: { id: 'desc' },
      take: SEARCH_SCAN_MAX,
    });

    const matched: number[] = [];
    for (const m of candidates) {
      if (m.link_preview || LINK_RE.test(decryptMessageContent(m) ?? ''))
        matched.push(m.id);
      if (matched.length === limit) break;
    }
    const next_cursor =
      matched.length === limit
        ? matched[matched.length - 1]
        : candidates.length === SEARCH_SCAN_MAX
          ? candidates[candidates.length - 1].id
          : null;

    const found = matched.length
      ? await this.prismaService.messages.findMany({
          where: { id: { in: matched } },
          include: MESSAGE_INCLUDE,
          orderBy: { id: 'desc' },
        })
      : [];
    return this.page(currentUserId, found, next_cursor);
  }

  /** Visible to this member: not hidden for them, not deleted, not in a deleted topic (or only the asked topic). */
  private async scope(
    conversationId: number,
    currentUserId: string,
    topicHash?: string,
  ): Promise<Prisma.messagesWhereInput> {
    return {
      conversation_id: conversationId,
      deleted_at: null,
      ...notHiddenFor(currentUserId),
      ...(await this.topicWhere(conversationId, topicHash)),
    };
  }

  private async topicWhere(
    conversationId: number,
    topicHash?: string,
  ): Promise<Prisma.messagesWhereInput> {
    if (!topicHash)
      return { OR: [{ topic_id: null }, { topic: { status: 1 } }] };
    if (topicHash === 'general') return { topic_id: null };
    const topic = await this.prismaService.conversation_topics.findFirst({
      where: { hash: topicHash, conversation_id: conversationId, status: 1 },
      select: { id: true },
    });
    // the same answer as the message list for a topic that is not (or no longer) in this conversation
    if (!topic)
      throw new NotFoundException('Topic not found!||រកមិនឃើញប្រធានបទ!');
    return { topic_id: topic.id };
  }

  private async page(
    currentUserId: string,
    found: ConstructorParameters<typeof MessageResponseDto>[0][],
    next_cursor: number | null,
  ): Promise<MessageListResponseDto> {
    const baseUrl = await this.settingService.getFileBaseUrl(currentUserId);
    return new MessageListResponseDto({
      data: found.map((m) => new MessageResponseDto(m, baseUrl)),
      next_cursor,
    });
  }
}
