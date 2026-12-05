import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { AttachmentsService } from '../attachments/attachments.service';
import { LinkPreviewService } from './link-preview.service';
import { firstUrl } from './link-preview.fetcher';
import { PrismaService } from '../../core/services/prisma/prisma.service';
import { SettingService } from '../../core/services/setting/setting.service';
import { ChatEventsService } from '../../common/services/chat-events/chat-events.service';
import { generateHash } from '../../common/utils/generate-hash.util';
import { isUniqueConstraintViolation } from '../../common/utils/prisma-error.util';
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
import { MentionPushService } from '../../common/services/mention-push/mention-push.service';
import { chatRateLimiter } from '../../common/services/rate-limit/rate-limit';
import {
  checkMentions,
  keptMentions,
  MENTION_MESSAGES,
  mentionedUsers,
  type MentionInput,
} from '../../common/utils/mentions.util';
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
  UnreadMentionDto,
  UnreadMentionListDto,
  quoteIn,
} from './messages.model';
import {
  LINK_RE,
  MEDIA_KIND_WHERE,
  attachmentFileName,
  displayFileName,
} from './media-kinds';
import {
  decryptMessageContent,
  encryptMessageContent,
} from '../../common/utils/message-crypto.util';
import { expiryFor, forwardExpiry } from '../../common/utils/disappearing';
import {
  assertCanSendIn,
  assertRightIn,
  groupAdminEnabled,
  mayEmbedLinksIn,
  slowModeFor,
  rightBit,
  rightsOf,
  runWithAdminLog,
} from '../../common/utils/group-admin';
// T3: every message read brings its sticker (STICKER_INCLUDE next to each poll include)
import { STICKER_INCLUDE } from '../stickers/sticker-view';

export type ResolvedAttachment = {
  file_url: string;
  file_type: string;
  is_voice: boolean;
  size: number | null;
  width: number | null;
  height: number | null;
  duration_ms: number | null;
  waveform: Uint8Array<ArrayBuffer> | null;
  /** C4: the server-made preview of a PDF (from storage, never from the client) */
  thumb_url?: string | null;
  /** the cleaned display name (displayFileName); null = derive it from the path */
  file_name?: string | null;
};

/**
 * P2: the client's media hints for one attachment (DTO-validated). is_voice and the waveform stay only on audio;
 * width/height only on image/video; duration only on audio/video. thumb_url is never taken from the client.
 */
export function attachmentMeta(
  a: {
    is_voice?: boolean;
    size?: number;
    width?: number;
    height?: number;
    duration_ms?: number;
    waveform?: string;
  },
  fileType: string,
): Omit<ResolvedAttachment, 'file_url' | 'file_type'> {
  const audio = fileType === 'audio';
  const visual = fileType === 'image' || fileType === 'video';
  const wave = audio && a.waveform ? Buffer.from(a.waveform, 'base64') : null;
  return {
    is_voice: audio && a.is_voice === true,
    size: a.size ?? null,
    width: visual ? (a.width ?? null) : null,
    height: visual ? (a.height ?? null) : null,
    duration_ms: audio || fileType === 'video' ? (a.duration_ms ?? null) : null,
    waveform:
      wave && wave.length >= 1 && wave.length <= 64
        ? new Uint8Array(wave)
        : null,
  };
}

/** P0 search bounds: max rows decrypted per call, max results per page. */
export const SEARCH_SCAN_MAX = 2000;
export const SEARCH_LIMIT_MAX = 50;

/** P3a B9: how many different emoji one user may put on one message (Telegram allows 1-3). */
export const REACTIONS_PER_USER_MAX = 3;

/** P3a B7: messages this user hid with "delete for me" are left out of everything they list or count. */
export const notHiddenFor = (userId: string) =>
  ({
    hides: { none: { user_id: userId } },
  }) satisfies Prisma.messagesWhereInput;

/** P3d: a message's poll with its vote count (everyone sees the count). */
export const POLL_INCLUDE = {
  include: { _count: { select: { votes: true } } },
} as const;

/** P3c: how the scheduled-message timer sends (a user's own send passes none). */
export type SendOptions = {
  /** the scheduled row's hash becomes the message hash, so a retried send can never post twice */
  hash?: string;
  /** attachments proven when the message was queued */
  resolved?: ResolvedAttachment[];
  /** sent by the timer: the rate limit was spent when the user queued it */
  scheduled?: boolean;
  /** P3d: this message is a poll (PollsService builds it; the content is its fallback text) */
  poll?: Omit<Prisma.message_pollsCreateWithoutMessageInput, 'votes'>;
  /** P3j B25: a shared officer contact (set only by the trusted client route) */
  contactUserId?: string;
  /** T3: a sticker message (StickersService checked the sticker; the content is its emoji) */
  stickerId?: number;
};

@Injectable()
export class MessagesService {
  constructor(
    private readonly prismaService: PrismaService,
    private readonly settingService: SettingService,
    private readonly conversationsService: ConversationsService,
    private readonly chatEventsService: ChatEventsService,
    private readonly blocksService: BlocksService,
    private readonly mentionPush: MentionPushService = new MentionPushService(),
    /** C4: PDF previews are read from storage on send; absent in specs that do not need them */
    @Optional() private readonly attachments?: AttachmentsService,
    /** P3e: link previews after a send or edit (CHAT_LINK_PREVIEW=on); absent in specs that do not need them */
    @Optional() private readonly linkPreviews?: LinkPreviewService,
  ) {}

  async sendMessage(
    currentUserId: string,
    conversationHash: string,
    dto: SendMessageDto,
    opts: SendOptions = {},
  ): Promise<MessageResponseDto> {
    // P0: one budget for REST + socket sends (the gateway calls this too); P3c: a scheduled send spent it when queued
    if (!opts.scheduled) chatRateLimiter.assert('send', currentUserId);

    const {
      conversation,
      topic,
      repliedMessage,
      quote,
      attachments,
      mentions,
    } = await this.prepareSend(
      currentUserId,
      conversationHash,
      dto,
      opts.resolved,
      { poll: !!opts.poll, sticker: !!opts.stickerId },
    );

    // P4e F5: slow mode (a scheduled send was refused under slow mode, or queued before it was turned on)
    if (!opts.scheduled)
      await this.claimSlowModeSlot(conversation, currentUserId);

    const created = await this.prismaService.messages.create({
      data: {
        hash: opts.hash ?? generateHash(),
        conversation_id: conversation.id,
        sender_id: currentUserId,
        type: dto.type ?? message_type.text,
        ...encryptMessageContent(dto.content),
        replied_message_id: repliedMessage?.id,
        ...(quote
          ? { quote_offset: quote.offset, quote_length: quote.length }
          : {}),
        ...(dto.silent === true ? { is_silent: true } : {}),
        // T4: stamped by the chat's timer when it is actually sent (a scheduled message too, at its send time)
        expires_at: expiryFor(conversation),
        ...(opts.poll ? { poll: { create: opts.poll } } : {}),
        ...(opts.contactUserId ? { contact_user_id: opts.contactUserId } : {}),
        ...(opts.stickerId ? { sticker_id: opts.stickerId } : {}),
        topic_id: topic?.id ?? null,
        attachments: attachments.length ? { create: attachments } : undefined,
        mentions: mentions.length
          ? {
              create: mentions.map((m) => ({
                conversation_id: conversation.id,
                mentioned_user_id: m.user_id,
                text_offset: m.offset,
                text_length: m.length,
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
        mentions: true,
        poll: POLL_INCLUDE,
        sticker: STICKER_INCLUDE,
        link_preview: true,
      },
    });

    const baseUrl = await this.settingService.getFileBaseUrl(currentUserId);
    const response = new MessageResponseDto(created, baseUrl);
    this.broadcastToConversation(conversation, 'message:new', response);
    this.notifyMentions(
      conversation,
      response,
      currentUserId,
      mentionedUsers(mentions),
    );
    // P3e: the link preview comes after, as message:link_preview (the send never waits on another site)
    void this.linkPreviews?.attach(
      response,
      conversation,
      dto.link_preview !== false &&
        this.mayEmbedLinks(conversation, currentUserId),
    );

    return response;
  }

  /**
   * Every check a send makes, without sending: membership, a pending requester, a block, the topic, the reply and
   * its quote, the attachments and the mentions. P3c runs it when a message is scheduled and again when the timer
   * sends it, so a member who left, a new block or a closed topic stops a queued message too.
   * resolved: attachments proven when the message was queued (their upload proofs expire); still used once only.
   */
  async prepareSend(
    currentUserId: string,
    conversationHash: string,
    dto: SendMessageDto,
    resolved?: ResolvedAttachment[],
    kind: { poll?: boolean; sticker?: boolean } = {},
  ) {
    if (!dto.content && !(resolved ?? dto.attachments)?.length)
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

    await this.assertDirectNotBlocked(conversation, currentUserId);
    // P4e F3: the group's member permissions (and a restriction) for this kind of message
    assertCanSendIn(conversation, currentUserId, [
      ...((resolved ?? dto.attachments)?.length ? ['send_media' as const] : []),
      ...(kind.sticker ? ['send_stickers' as const] : []),
      ...(kind.poll ? ['send_polls' as const] : []),
    ]);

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

    // P3b B2: a quote is a range of the replied message's current text
    const quote = dto.quote
      ? quoteIn(
          repliedMessage && !repliedMessage.deleted_at
            ? decryptMessageContent(repliedMessage)
            : null,
          dto.quote.offset,
          dto.quote.length,
        )
      : null;
    if (dto.quote && (!quote || repliedMessage?.sticker_id))
      throw new BadRequestException({
        statusCode: 400,
        code: 'QUOTE_INVALID',
        message:
          'The quote must be a part of the replied message text!||សម្រង់ត្រូវតែជាផ្នែកមួយនៃអត្ថបទសារដែលឆ្លើយតប!',
      });

    const attachments = resolved
      ? await this.assertAttachmentsUnused(resolved)
      : await this.resolveAttachments(currentUserId, dto.attachments);
    const mentions = this.assertMentions(
      conversation,
      currentUserId,
      dto.content,
      dto.mentions,
    );
    return {
      conversation,
      topic,
      repliedMessage,
      quote,
      attachments,
      mentions,
    };
  }

  /**
   * P0c: every attachment must be this sender's own recent upload (the signed path from POST
   * v1/attachments/upload), used once. The stored url/type come from the proof; the client's type is ignored.
   */
  private async resolveAttachments(
    senderId: string,
    input: SendMessageDto['attachments'],
  ): Promise<ResolvedAttachment[]> {
    if (!input?.length) return [];
    const key = uploadProofKey(await this.settingService.getSecret());
    const out: ResolvedAttachment[] = [];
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
      const meta = attachmentMeta(a, r.fileType);
      // C4: a PDF's preview and its size come from storage (the thumbnail made at upload), never from the client
      const thumb =
        r.fileType === 'file'
          ? await this.attachments?.thumbFor(r.fileUrl)
          : null;
      out.push({
        file_url: r.fileUrl,
        file_type: r.fileType,
        ...meta,
        file_name: displayFileName(a.file_name, r.fileUrl),
        ...(thumb
          ? {
              thumb_url: thumb.thumb_url,
              width: thumb.width,
              height: thumb.height,
            }
          : {}),
      });
    }
    return this.assertAttachmentsUnused(out);
  }

  /** An upload is attached to one message only (P3c: checked again when a scheduled message is sent). */
  private async assertAttachmentsUnused(
    out: ResolvedAttachment[],
  ): Promise<ResolvedAttachment[]> {
    if (!out.length) return out;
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

    // P3g A8: reading the chat (any topic of it) ends "mark as unread"
    await this.conversationsService.clearMarkedUnread(
      currentUserId,
      conversation,
    );

    // Pb1: reading the conversation (or that topic) also reads the mentions of me in it
    await this.prismaService.message_mentions.updateMany({
      where: {
        conversation_id: conversation.id,
        mentioned_user_id: currentUserId,
        read_at: null,
        message: topicWhere,
      },
      data: { read_at: new Date() },
    });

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
        ...notHiddenFor(currentUserId),
        // T4: an expired (erased) message is gone from the history, not a "deleted" placeholder
        erased_at: null,
        ...(query.cursor ? { id: { lt: query.cursor } } : {}),
      },
      include: {
        replied_message: true,
        attachments: true,
        reactions: true,
        reads: true,
        deliveries: true,
        mentions: true,
        poll: POLL_INCLUDE,
        sticker: STICKER_INCLUDE,
        link_preview: true,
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
    chatRateLimiter.assert('search', currentUserId);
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
    chatRateLimiter.assert('search', currentUserId);
    // member-only: the caller's current conversations as an id list, so the scan walks the
    // messages(conversation_id, id) index instead of a per-row membership subquery
    const memberships = await this.prismaService.conversation_members.findMany({
      where: { user_id: currentUserId, left_at: null },
      select: { conversation_id: true },
    });
    if (!memberships.length)
      return new MessageListResponseDto({ data: [], next_cursor: null });

    return this.search(currentUserId, query, {
      conversation_id: { in: memberships.map((m) => m.conversation_id) },
    });
  }

  // Content is encrypted, so matching happens here instead of in SQL. P0 bound: one call decrypts at
  // most SEARCH_SCAN_MAX of the newest candidates (older than `cursor`); when that cap ends the scan
  // before `limit` matches, next_cursor points past the scanned rows so the client can page on.
  private async search(
    currentUserId: string,
    query: SearchMessagesQueryDto,
    scope: Prisma.messagesWhereInput,
  ): Promise<MessageListResponseDto> {
    const limit = Math.min(query.limit ?? 20, SEARCH_LIMIT_MAX);
    const term = query.q.trim().toLowerCase();
    // P3i A13: a type filter narrows the scan in SQL (attachments of that kind) or, for links, in the match below
    const kind = query.type;
    const fileKind = kind && kind !== 'links' ? MEDIA_KIND_WHERE[kind] : null;

    const candidates = await this.prismaService.messages.findMany({
      where: {
        // skip messages in a deleted topic
        AND: [
          scope,
          { OR: [{ topic_id: null }, { topic: { status: 1 } }] },
          // a photo or file without a caption can still match by its file name: with a kind, only that kind;
          // with no type ("All"), text or any attachment (G 2026-12-05, as Telegram); links match text only
          fileKind
            ? { attachments: { some: fileKind } }
            : kind === 'links'
              ? { message_conent: { not: null } }
              : {
                  OR: [
                    { message_conent: { not: null } },
                    { attachments: { some: {} } },
                  ],
                },
        ],
        deleted_at: null,
        ...notHiddenFor(currentUserId),
        ...(query.cursor ? { id: { lt: query.cursor } } : {}),
      },
      select: {
        id: true,
        message_conent: true,
        message_key: true,
        attachments: fileKind
          ? { where: fileKind, select: { file_url: true, file_name: true } }
          : kind === 'links'
            ? false
            : { select: { file_url: true, file_name: true } },
        link_preview: kind === 'links' ? { select: { id: true } } : false,
      },
      orderBy: { id: 'desc' },
      take: SEARCH_SCAN_MAX,
    });

    const matchedIds: number[] = [];
    for (const message of candidates) {
      const text = decryptMessageContent(message) ?? '';
      let hit =
        text.toLowerCase().includes(term) ||
        (message.attachments ?? []).some((a) =>
          attachmentFileName(a.file_url, a.file_name)
            .toLowerCase()
            .includes(term),
        );
      if (hit && kind === 'links')
        hit = !!message.link_preview || LINK_RE.test(text);
      if (hit) matchedIds.push(message.id);
      if (matchedIds.length === limit) break;
    }

    const next_cursor =
      matchedIds.length === limit
        ? matchedIds[matchedIds.length - 1]
        : candidates.length === SEARCH_SCAN_MAX
          ? candidates[candidates.length - 1].id
          : null;

    const found = matchedIds.length
      ? await this.prismaService.messages.findMany({
          where: { id: { in: matchedIds } },
          include: {
            replied_message: true,
            attachments: true,
            reactions: true,
            reads: true,
            deliveries: true,
            mentions: true,
            poll: POLL_INCLUDE,
            sticker: STICKER_INCLUDE,
            link_preview: true,
          },
          orderBy: { id: 'desc' },
        })
      : [];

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
    chatRateLimiter.assert('react', currentUserId);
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

    const mine = { message_id: message.id, user_id: currentUserId };
    const key = {
      message_id_user_id_reaction: { ...mine, reaction: dto.reaction },
    };
    const create = {
      hash: generateHash(),
      ...mine,
      reaction: dto.reaction,
    };
    let reaction: Awaited<
      ReturnType<typeof this.prismaService.message_reactions.create>
    >;
    if (dto.add) {
      // P3a B9: add next to my other emoji (the same one again changes nothing). sec P3 #8: count and add under a
      // lock on the message row, so parallel adds of different emoji cannot pass the cap together
      try {
        const out = await this.prismaService.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT id FROM messages WHERE id = ${message.id} FOR UPDATE`;
          const had = await tx.message_reactions.findMany({ where: mine });
          const same = had.find((r) => r.reaction === dto.reaction);
          if (same) return { same };
          if (had.length >= REACTIONS_PER_USER_MAX)
            throw new BadRequestException({
              statusCode: 400,
              code: 'REACTION_LIMIT',
              message: `At most ${REACTIONS_PER_USER_MAX} reactions per message!||អាចដាក់ប្រតិកម្មបានច្រើនបំផុត ${REACTIONS_PER_USER_MAX} ក្នុងមួយសារ!`,
            });
          return { made: await tx.message_reactions.create({ data: create }) };
        });
        if (out.same) return new MessageReactionDto(out.same);
        reaction = out.made!;
      } catch (e) {
        // a second tap at the same moment: the first one's row is the answer
        if (!isUniqueConstraintViolation(e)) throw e;
        return new MessageReactionDto(
          await this.prismaService.message_reactions.findUniqueOrThrow({
            where: key,
          }),
        );
      }
    } else {
      // the app 1.3.1 contract: this emoji becomes my only reaction on the message
      const [, row] = await this.prismaService.$transaction([
        this.prismaService.message_reactions.deleteMany({
          where: { ...mine, reaction: { not: dto.reaction } },
        }),
        this.prismaService.message_reactions.upsert({
          where: key,
          update: {},
          create,
        }),
      ]);
      reaction = row;
    }

    this.broadcastToConversation(conversation, 'reaction:added', {
      conversation_hash: conversationHash,
      message_hash: messageHash,
      user_id: currentUserId,
      reaction: reaction.reaction,
      // P3a: false = this replaced the user's reactions (as before); true = added next to them
      add: dto.add === true,
    });

    return new MessageReactionDto(reaction);
  }

  async removeReaction(
    currentUserId: string,
    conversationHash: string,
    messageHash: string,
    only?: string,
  ): Promise<void> {
    chatRateLimiter.assert('react', currentUserId);
    const conversation = await this.conversationsService.assertMembership(
      conversationHash,
      currentUserId,
    );
    const message = await this.getOwnedMessage(conversation.id, messageHash);

    const deleted = await this.prismaService.message_reactions.deleteMany({
      where: {
        message_id: message.id,
        user_id: currentUserId,
        // P3a B9: one emoji only (the column is binary, so the match is exact)
        ...(only !== undefined ? { reaction: only } : {}),
      },
    });

    if (deleted.count === 0) return; // nothing to remove — idempotent, not an error

    this.broadcastToConversation(conversation, 'reaction:removed', {
      conversation_hash: conversationHash,
      message_hash: messageHash,
      user_id: currentUserId,
      // P3a: the emoji removed; null = all of this user's reactions (as before)
      reaction: only ?? null,
    });
  }

  /**
   * P3a B7 "delete for me": any message the member can see disappears for them only (others, and the sender's own
   * unsend, are untouched). Idempotent. The user's other devices hear message:hidden in their user room only.
   */
  async hideMessage(
    currentUserId: string,
    conversationHash: string,
    messageHash: string,
  ): Promise<void> {
    const conversation = await this.conversationsService.assertMembership(
      conversationHash,
      currentUserId,
    );
    const message = await this.getOwnedMessage(conversation.id, messageHash);
    const made = await this.prismaService.message_hides.createMany({
      data: [{ message_id: message.id, user_id: currentUserId }],
      skipDuplicates: true,
    });
    if (made.count === 0) return;
    this.chatEventsService.safeBroadcast(() =>
      this.chatEventsService.notifyUser(currentUserId, 'message:hidden', {
        conversation_hash: conversationHash,
        message_hash: messageHash,
      }),
    );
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
    this.assertMayPin(conversation, currentUserId);
    const message = await this.getOwnedMessage(conversation.id, messageHash);

    if (message.deleted_at)
      throw new BadRequestException(
        'Cannot pin a deleted message!||មិនអាចខ្ទាស់សារដែលបានលុបទេ!',
      );

    const updated = await runWithAdminLog(
      this.prismaService,
      (db) =>
        db.messages.update({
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
            mentions: true,
            poll: POLL_INCLUDE,
            sticker: STICKER_INCLUDE,
            link_preview: true,
          },
        }),
      () =>
        this.pinLog(conversation, currentUserId, 'message_pinned', messageHash),
    );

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
    this.assertMayPin(conversation, currentUserId);
    const message = await this.getOwnedMessage(conversation.id, messageHash);

    if (!message.is_pinned) return; // wasn't pinned — idempotent, not an error

    await runWithAdminLog(
      this.prismaService,
      (db) =>
        db.messages.update({
          where: { id: message.id },
          data: { is_pinned: false, pinned_at: null, pinned_by: null },
        }),
      () =>
        this.pinLog(
          conversation,
          currentUserId,
          'message_unpinned',
          messageHash,
        ),
    );

    this.broadcastToConversation(conversation, 'message:unpinned', {
      conversation_hash: conversationHash,
      message_hash: messageHash,
      user_id: currentUserId,
    });
  }

  /** P4e F3: links in a group get a preview only while the sender may embed links (flag off: always). */
  private mayEmbedLinks(
    conversation: Parameters<typeof mayEmbedLinksIn>[0],
    userId: string,
  ): boolean {
    return mayEmbedLinksIn(conversation, userId);
  }

  /**
   * P4e F5: under slow mode a plain member sends once per wait. The slot is claimed in one conditional update, so
   * two sends at once cannot both pass; else 429 SLOW_MODE with retry_after_s.
   */
  async claimSlowModeSlot(
    conversation: Parameters<typeof slowModeFor>[0] & {
      members: { id: number; user_id: string; left_at?: Date | null }[];
    },
    userId: string,
    now: Date = new Date(),
  ): Promise<void> {
    const slow = slowModeFor(conversation, userId);
    if (!slow) return;
    const members: { id: number; user_id: string; left_at?: Date | null }[] =
      conversation.members;
    const me = members.find((m) => m.user_id === userId && !m.left_at)!;
    const cutoff = new Date(now.getTime() - slow * 1000);
    const { count } = await this.prismaService.conversation_members.updateMany({
      where: {
        id: me.id,
        OR: [{ last_sent_at: null }, { last_sent_at: { lte: cutoff } }],
      },
      data: { last_sent_at: now },
    });
    if (count) return;
    const row = await this.prismaService.conversation_members.findUnique({
      where: { id: me.id },
      select: { last_sent_at: true },
    });
    const last = row?.last_sent_at?.getTime() ?? now.getTime();
    throw new HttpException(
      {
        statusCode: 429,
        code: 'SLOW_MODE',
        retry_after_s: Math.max(
          1,
          Math.ceil((last + slow * 1000 - now.getTime()) / 1000),
        ),
        message:
          'Slow mode is on: please wait before sending again!||របៀបយឺតកំពុងបើក៖ សូមរង់ចាំមុននឹងផ្ញើម្តងទៀត!',
      },
      429,
    );
  }

  /** P4e F5: a plain member cannot schedule while slow mode is on (403 SLOW_MODE_NO_SCHEDULE). */
  assertMaySchedule(
    conversation: Parameters<typeof slowModeFor>[0],
    userId: string,
  ): void {
    if (slowModeFor(conversation, userId))
      throw new ForbiddenException({
        statusCode: 403,
        code: 'SLOW_MODE_NO_SCHEDULE',
        message:
          "Slow mode is on: messages can't be scheduled!||របៀបយឺតកំពុងបើក៖ មិនអាចកំណត់ពេលផ្ញើសារបានទេ!",
      });
  }

  /** P4e F3: in a group, pinning needs pin_messages (an admin right, or the members' permission). */
  private assertMayPin(
    conversation: Parameters<typeof assertRightIn>[0],
    userId: string,
  ): void {
    if (!groupAdminEnabled() || conversation.type !== conversation_type.group)
      return;
    assertRightIn(conversation, userId, 'pin_messages', 'pin_messages');
  }

  /**
   * Another member's message: flag off (or a direct chat) never. P4e F3: in a group, an admin with delete_messages,
   * but the owner's messages only by the owner.
   */
  private assertMayDeleteOthers(
    conversation: Parameters<typeof assertRightIn>[0],
    userId: string,
    message: { sender_id: string },
  ): void {
    const own = new ForbiddenException(
      'You can only delete your own messages!||អ្នកអាចលុបបានតែសារផ្ទាល់ខ្លួនប៉ុណ្ណោះ!',
    );
    if (!groupAdminEnabled() || conversation.type !== conversation_type.group)
      throw own;
    const actor = conversation.members.find(
      (m) => m.user_id === userId && !m.left_at,
    );
    if ((rightsOf(actor) & rightBit('delete_messages')) === 0) throw own;
    const sender = conversation.members.find(
      (m) => m.user_id === message.sender_id,
    );
    if (
      sender?.role === conversation_member_role.owner &&
      actor?.role !== conversation_member_role.owner
    )
      throw new ForbiddenException({
        statusCode: 403,
        code: 'DELETE_TARGET_DENIED',
        message:
          "Only the owner can delete the owner's messages!||មានតែម្ចាស់ក្រុមទេដែលអាចលុបសាររបស់ម្ចាស់ក្រុមបាន!",
      });
  }

  /** P4e F9: a pin or unpin in a group goes in the admin log (a direct chat has none). */
  private pinLog(
    conversation: { id: number; type: conversation_type | null },
    actorId: string,
    action: 'message_pinned' | 'message_unpinned',
    messageHash: string,
  ) {
    return conversation.type === conversation_type.group
      ? {
          conversation_id: conversation.id,
          actor_id: actorId,
          action,
          details: { message_hash: messageHash },
        }
      : null;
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
      where: {
        conversation_id: conversation.id,
        is_pinned: true,
        ...notHiddenFor(currentUserId),
      },
      include: {
        replied_message: true,
        attachments: true,
        reactions: true,
        reads: true,
        deliveries: true,
        mentions: true,
        poll: POLL_INCLUDE,
        sticker: STICKER_INCLUDE,
        link_preview: true,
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
    // T3: a sticker's text is its emoji fallback
    if (message.sticker_id)
      throw new BadRequestException({
        statusCode: 400,
        code: 'STICKER_NOT_EDITABLE',
        message: 'A sticker cannot be edited!||មិនអាចកែសម្រួលស្ទីគ័របានទេ!',
      });
    // P3d: a poll's text is its fallback; changing it would no longer match the poll
    if (message.poll)
      throw new BadRequestException({
        statusCode: 400,
        code: 'POLL_NOT_EDITABLE',
        message: 'A poll cannot be edited!||មិនអាចកែសម្រួលការស្ទង់មតិបានទេ!',
      });

    // Pb1: the new text's mentions (checked like a send); an app that sends none keeps the ones still on an "@"
    const stored = await this.prismaService.message_mentions.findMany({
      where: { message_id: message.id },
    });
    const before: MentionInput[] = stored.map((m) => ({
      user_id: m.mentioned_user_id,
      offset: m.text_offset,
      length: m.text_length,
    }));
    const next =
      dto.mentions !== undefined
        ? this.assertMentions(
            conversation,
            currentUserId,
            dto.content,
            dto.mentions,
          )
        : keptMentions(before, dto.content);
    const key = (m: MentionInput) => `${m.user_id}|${m.offset}|${m.length}`;
    const nextKeys = new Set(next.map(key));
    const beforeKeys = new Set(before.map(key));
    const dropIds = stored
      .filter(
        (m) =>
          !nextKeys.has(
            key({
              user_id: m.mentioned_user_id,
              offset: m.text_offset,
              length: m.text_length,
            }),
          ),
      )
      .map((m) => m.id);
    const added = next.filter((m) => !beforeKeys.has(key(m)));
    const beforeUsers = new Set(before.map((m) => m.user_id));

    const [, , updated] = await this.prismaService.$transaction([
      this.prismaService.message_mentions.deleteMany({
        where: { id: { in: dropIds.length ? dropIds : [-1] } },
      }),
      this.prismaService.message_mentions.createMany({
        data: added.map((m) => ({
          message_id: message.id,
          conversation_id: conversation.id,
          mentioned_user_id: m.user_id,
          text_offset: m.offset,
          text_length: m.length,
        })),
        skipDuplicates: true,
      }),
      this.prismaService.messages.update({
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
          mentions: true,
          poll: POLL_INCLUDE,
          sticker: STICKER_INCLUDE,
          link_preview: true,
        },
      }),
    ]);

    const baseUrl = await this.settingService.getFileBaseUrl(currentUserId);
    const response = new MessageResponseDto(updated, baseUrl);
    this.broadcastToConversation(conversation, 'message:edited', response);
    this.notifyMentions(
      conversation,
      response,
      currentUserId,
      mentionedUsers(added).filter((u) => !beforeUsers.has(u)),
    );
    // P3e: the new text's preview replaces the old one (or the old one goes). sec P3 #4: unless the sender said
    // no: now, or at send (a link with no stored preview); a miss is retried only when the edit asks for it
    const hadLink = !!firstUrl(decryptMessageContent(message));
    const wanted = dto.link_preview ?? (!!message.link_preview || !hadLink);
    void this.linkPreviews?.refresh(
      response,
      conversation,
      wanted && this.mayEmbedLinks(conversation, currentUserId),
    );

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

    const byAdmin = message.sender_id !== currentUserId;
    if (byAdmin)
      this.assertMayDeleteOthers(conversation, currentUserId, message);
    if (message.deleted_at) return; // already deleted — idempotent

    const erase = (db: Prisma.TransactionClient) => [
      db.message_attachments.deleteMany({
        where: { message_id: message.id },
      }),
      db.message_mentions.deleteMany({
        where: { message_id: message.id },
      }),
      db.messages.update({
        where: { id: message.id },
        data: {
          message_conent: null,
          message_key: null,
          deleted_at: new Date(),
        },
      }),
    ];
    if (!byAdmin)
      await this.prismaService.$transaction(erase(this.prismaService));
    // P4e F3: an admin deleting another member's message: the erase and its admin log row in one transaction
    else
      await runWithAdminLog(
        this.prismaService,
        async (db) => {
          for (const op of erase(db)) await op;
        },
        () => ({
          conversation_id: conversation.id,
          actor_id: currentUserId,
          action: 'message_deleted',
          target_user_id: message.sender_id,
          details: { message_hash: messageHash },
        }),
      );

    this.broadcastToConversation(conversation, 'message:deleted', {
      conversation_hash: conversationHash,
      message_hash: messageHash,
    });
  }

  /** A direct chat with a user who blocked me (or whom I blocked) takes no new message: send, forward, schedule,
   * and (sec P3 #9) a poll vote. */
  async assertDirectNotBlocked(
    conversation: {
      type: conversation_type | null;
      members: { user_id: string; left_at: Date | null }[];
    },
    currentUserId: string,
  ): Promise<void> {
    if (conversation.type !== conversation_type.direct) return;
    const otherMember = conversation.members.find(
      (member) => member.user_id !== currentUserId && !member.left_at,
    );
    if (otherMember)
      await this.blocksService.assertNotBlocked(
        currentUserId,
        otherMember.user_id,
      );
  }

  async forwardMessage(
    currentUserId: string,
    sourceConversationHash: string,
    messageHash: string,
    dto: ForwardMessageDto,
  ): Promise<MessageResponseDto> {
    // sec P3 #5: a forward is a send: the same budget and the same block rule
    chatRateLimiter.assert('send', currentUserId);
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
    await this.assertDirectNotBlocked(targetConversation, currentUserId);

    const source = await this.getOwnedMessage(
      sourceConversation.id,
      messageHash,
    );

    if (source.deleted_at)
      throw new BadRequestException(
        'Cannot forward a deleted message!||មិនអាចបញ្ជូនសារដែលបានលុបបានទេ!',
      );
    // P4e F3: a forward into a group needs the permissions a send of the same kind would
    assertCanSendIn(targetConversation, currentUserId, [
      ...(source.attachments.length ? ['send_media' as const] : []),
      ...(source.sticker_id ? ['send_stickers' as const] : []),
    ]);
    const keepPreview = this.mayEmbedLinks(targetConversation, currentUserId);
    // P4e F5: a forward is a send: slow mode too
    await this.claimSlowModeSlot(targetConversation, currentUserId);

    // Always credit the original sender, even when forwarding a message
    // that was itself forwarded — this way forwards never chain.
    // P3b B4: hide_sender sends a copy as the forwarder's own message (no "forwarded from").
    const originalSenderId =
      dto.hide_sender === true
        ? null
        : (source.original_sender_id ?? source.sender_id);

    const created = await this.prismaService.messages.create({
      data: {
        hash: generateHash(),
        conversation_id: targetConversation.id,
        sender_id: currentUserId,
        type: source.type ?? message_type.text,
        message_conent: source.message_conent,
        message_key: source.message_key,
        original_sender_id: originalSenderId,
        // T4: a copy never outlives its original, nor the target chat's timer
        expires_at: forwardExpiry(source.expires_at, targetConversation),
        // P3j: a forwarded contact stays a contact (each viewer's card is still checked by OMS)
        contact_user_id: source.contact_user_id,
        // T3: a forwarded sticker points at the same sticker (members of the new chat may then open its image)
        sticker_id: source.sticker_id,
        // sec P3 #4: the copy shows what the source shows (its sealed preview copied, no new fetch; none = none)
        link_preview:
          source.link_preview && keepPreview
            ? {
                create: {
                  payload: source.link_preview.payload,
                  payload_key: source.link_preview.payload_key,
                },
              }
            : undefined,
        attachments: source.attachments.length
          ? {
              create: source.attachments.map((a) => ({
                file_url: a.file_url,
                file_type: a.file_type,
                // P2: a forward keeps the media metadata
                is_voice: a.is_voice,
                size: a.size,
                width: a.width,
                height: a.height,
                duration_ms: a.duration_ms,
                waveform: a.waveform,
                thumb_url: a.thumb_url,
                file_name: a.file_name,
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
        mentions: true,
        poll: POLL_INCLUDE,
        sticker: STICKER_INCLUDE,
        link_preview: true,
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
        mentions: true,
        poll: POLL_INCLUDE,
        sticker: STICKER_INCLUDE,
        link_preview: true,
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
  /** Pb1: unread mentions of me in a conversation, oldest first (at most 100), for "next @". */
  async listUnreadMentions(
    currentUserId: string,
    conversationHash: string,
    topicHash?: string,
  ): Promise<UnreadMentionListDto> {
    const conversation = await this.conversationsService.assertMembership(
      conversationHash,
      currentUserId,
    );
    const topicWhere = await this.topicWhere(conversation.id, topicHash);
    const where: Prisma.message_mentionsWhereInput = {
      conversation_id: conversation.id,
      mentioned_user_id: currentUserId,
      read_at: null,
      message: {
        deleted_at: null,
        ...topicWhere,
        ...notHiddenFor(currentUserId),
      },
    };
    const [rows, grouped] = await Promise.all([
      this.prismaService.message_mentions.findMany({
        where,
        distinct: ['message_id'],
        orderBy: { message_id: 'asc' },
        take: 100,
        select: {
          message: {
            select: { id: true, hash: true, topic_id: true, created_at: true },
          },
        },
      }),
      this.prismaService.message_mentions.groupBy({
        by: ['message_id'],
        where,
      }),
    ]);
    return new UnreadMentionListDto(
      rows.map((r) => new UnreadMentionDto(r.message)),
      grouped.length,
    );
  }

  private assertMentions(
    conversation: {
      type: conversation_type | null;
      members: { user_id: string; left_at: Date | null }[];
    },
    senderId: string,
    content: string | null | undefined,
    input: MentionInput[] | undefined,
  ): MentionInput[] {
    const r = checkMentions(input, {
      content,
      senderId,
      memberIds: new Set(this.activeMemberIds(conversation)),
      isGroup: conversation.type === conversation_type.group,
    });
    if (r.ok) return r.mentions;
    const forbidden = r.code === 'MENTION_NOT_MEMBER';
    const body = {
      statusCode: forbidden ? 403 : 400,
      code: r.code,
      message: MENTION_MESSAGES[r.code],
    };
    throw forbidden
      ? new ForbiddenException(body)
      : new BadRequestException(body);
  }

  /**
   * Pb1: tell each newly mentioned member (their own room, every device), and ask the api for a mobile push without
   * the text ("<name> mentioned you in <group>"). A mention wakes a muted group; "mute mentions too" stops the push.
   */
  private notifyMentions(
    conversation: {
      hash: string;
      name: string | null;
      members: {
        user_id: string;
        left_at: Date | null;
        is_mentions_muted?: boolean;
      }[];
    },
    message: MessageResponseDto,
    senderId: string,
    userIds: string[],
  ): void {
    if (userIds.length === 0) return;
    this.chatEventsService.safeBroadcast(() =>
      this.chatEventsService.notifyUsers(userIds, 'mention:new', {
        conversation_hash: conversation.hash,
        message_hash: message.hash,
        message_id: message.id,
        topic_id: message.topic_id,
        sender_id: senderId,
        // P3c B22: a silent message shows its mention without a sound (field only then: old payload unchanged)
        ...(message.is_silent ? { is_silent: true } : {}),
      }),
    );
    // P3c B22: a silent message sends no mobile push
    if (message.is_silent) return;
    const wake = userIds.filter(
      (id) =>
        !conversation.members.find((m) => m.user_id === id && !m.left_at)
          ?.is_mentions_muted,
    );
    void this.mentionPush.send({
      sender_id: senderId,
      user_ids: wake,
      conversation_hash: conversation.hash,
      conversation_name: conversation.name ?? null,
    });
  }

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
