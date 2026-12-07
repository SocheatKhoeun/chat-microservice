import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../core/services/prisma/prisma.service';
import { SettingService } from '../../core/services/setting/setting.service';
import { ChatEventsService } from '../../common/services/chat-events/chat-events.service';
import { generateHash } from '../../common/utils/generate-hash.util';
import { directConversationKey } from '../../common/utils/conversation-key.util';
import {
  isUniqueConstraintViolation,
  withTxRetry,
} from '../../common/utils/prisma-error.util';
import type {
  conversation_members,
  conversations,
} from '../../../generated/prisma/client';
import { Prisma } from '../../../generated/prisma/client';
import {
  type AdminRight,
  DEFAULT_ADMIN_RIGHTS,
  type MemberPerm,
  ALL_MEMBER_PERMS,
  assertCanSendIn,
  assertRightIn,
  deniedNow,
  permsView,
  groupAdminEnabled,
  isBannedNow,
  rightBit,
  rightsOf,
  runWithAdminLog,
  writeAdminLog,
} from '../../common/utils/group-admin';
import {
  conversation_member_role,
  conversation_type,
  message_type,
} from '../../../generated/prisma/enums';
import { BlocksService } from '../blocks/blocks.service';
import {
  AddGroupMembersDto,
  ConversationListItemDto,
  ConversationListResponseDto,
  ConversationMessageResponseDto,
  ConversationResponseDto,
  ConversationSettingsDto,
  CreateGroupConversationDto,
  GroupConversationResponseDto,
  GroupMemberDto,
  ListConversationsQueryDto,
  StartDirectConversationDto,
  UpdateConversationSettingsDto,
  UpdateGroupDto,
  UpdateMemberRoleDto,
} from './conversations.model';
import { STICKER_INCLUDE } from '../stickers/sticker-view';

type ConversationWithMembers = Prisma.conversationsGetPayload<{
  include: { members: { include: { user: true } } };
}>;
import { encryptMessageContent } from '../../common/utils/message-crypto.util';
import { chatTimer, expiryFor } from '../../common/utils/disappearing';
import { chatRateLimiter } from '../../common/services/rate-limit/rate-limit';

/** Unread for this user: a message from someone else they have not read (not hidden, not in a deleted topic),
 * or P3g A8: marked unread by hand. A conversation_members filter. */
export const unreadMembership = (userId: string) =>
  ({
    OR: [
      { marked_unread_at: { not: null } },
      {
        conversation: {
          messages: {
            some: {
              sender_id: { not: userId },
              reads: { none: { user_id: userId } },
              hides: { none: { user_id: userId } },
              erased_at: null,
              // skip messages in a deleted topic
              OR: [{ topic_id: null }, { topic: { status: 1 } }],
            },
          },
        },
      },
    ],
  }) satisfies Prisma.conversation_membersWhereInput;

/**
 * P3h E3: a chat the user deleted (hidden_at) stays out of their lists until it holds a message not hidden for them,
 * i.e. one newer than the delete (the delete hid every older one), so a send needs no extra write.
 */
export const shownInList = (userId: string) =>
  ({
    AND: [
      {
        OR: [
          { hidden_at: null },
          {
            conversation: {
              messages: { some: { hides: { none: { user_id: userId } } } },
            },
          },
        ],
      },
    ],
  }) satisfies Prisma.conversation_membersWhereInput;

@Injectable()
export class ConversationsService {
  constructor(
    private readonly prismaService: PrismaService,
    private readonly settingService: SettingService,
    private readonly chatEventsService: ChatEventsService,
    private readonly blocksService: BlocksService,
  ) {}

  async startDirectConversation(
    currentUserId: string,
    dto: StartDirectConversationDto,
    oauthClientId: number | null,
  ): Promise<ConversationResponseDto> {
    // sec-oms-11d: with the client flag ON a user token only resumes an existing conversation; checked
    // before any user lookup or creation, so the refusal says nothing about the target
    if (
      dto.user_id !== currentUserId &&
      (await this.firstContactServerOnly(currentUserId)) &&
      !(await this.hasDirectConversation(currentUserId, dto.user_id))
    )
      throw this.firstContactForbidden();

    const targetUser = await this.findOrCreateUser(dto.user_id, oauthClientId);

    const targetUserId = targetUser.id;

    if (targetUserId === currentUserId)
      throw new BadRequestException(
        'You cannot start a conversation with yourself!||អ្នកមិនអាចជជែកជាមួយខ្លួនឯងបានទេ!',
      );

    await this.blocksService.assertNotBlocked(currentUserId, targetUserId);

    const directConversation = await this.findOrCreateDirectConversation(
      currentUserId,
      targetUserId,
    );
    // sec-oms-11b: a pending requester cannot "re-start" the conversation to slip a message in
    this.assertNotPendingRequester(directConversation, currentUserId);

    // chat-direct-conv-tx-timeout: the conversation and its two members exist now (made together once, see
    // findOrCreateDirectConversation), so a start writes one row: its message. No interactive transaction
    // is held open across round trips (P2028 under the full smoke) and no INSERT IGNORE of the same member
    // rows meets another start's (MySQL 1213 deadlock with 20 starts at once).
    const conversation = directConversation;
    // Every "start" always sends a message, so the other user has something to be
    // notified about — whether the conversation is brand new or already existed.
    const message = await withTxRetry(() =>
      this.prismaService.messages.create({
        data: {
          hash: generateHash(),
          conversation_id: conversation.id,
          sender_id: currentUserId,
          type: message_type.text,
          ...encryptMessageContent(dto.message),
          // T4: "start" into an existing direct chat with a timer is a timed message too
          expires_at: expiryFor(conversation),
        },
      }),
    );

    const baseUrl = await this.settingService.getFileBaseUrl(currentUserId);
    const response = new ConversationResponseDto(
      {
        id: conversation.id,
        hash: conversation.hash,
        type: conversation.type,
        sender_id: targetUser.id,
        message,
        created_at: conversation.created_at,
        updated_at: conversation.updated_at,
      },
      baseUrl,
    );

    this.chatEventsService.safeBroadcast(() =>
      this.chatEventsService.notifyUser(targetUserId, 'conversation_started', {
        ...response,
        sender_id: currentUserId,
      }),
    );

    return response;
  }

  /**
   * chat-list-join-gap: a list is read from one snapshot, so a chat's last message, its unread number and its place
   * (pinned, unread, rest) belong together even when a message arrives in between. It also takes one connection per
   * call instead of several at once. `read` must not query outside `db`: it would hold one connection and wait for another.
   */
  private async listRead<T>(
    currentUserId: string,
    read: (db: Prisma.TransactionClient, baseUrl: string) => Promise<T>,
  ): Promise<T> {
    const baseUrl = await this.settingService.getFileBaseUrl(currentUserId);
    return this.prismaService.$transaction((db) => read(db, baseUrl), {
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
      // a busy server answers late, as before: not with an error after Prisma's 2 s and 5 s
      maxWait: 10_000,
      timeout: 30_000,
    });
  }

  // Page 1 (no cursor): pinned, then unread, then the rest by last activity.
  // The cursor pages through the rest only, so nothing repeats.
  // chat-inbox-paging-last-message (CEO Yes 2026-12-05): unread and the rest go by last activity (the newest
  // message, else the chat's creation), newest first, not by conversation id: an old direct chat with a new
  // message is back at the top and never falls past the first page.
  listConversations(
    currentUserId: string,
    query: ListConversationsQueryDto,
  ): Promise<ConversationListResponseDto> {
    return this.listRead(currentUserId, (db, baseUrl) =>
      this.listConversationsIn(db, baseUrl, currentUserId, query),
    );
  }

  private async listConversationsIn(
    db: Prisma.TransactionClient,
    baseUrl: string,
    currentUserId: string,
    query: ListConversationsQueryDto,
  ): Promise<ConversationListResponseDto> {
    const limit = query.take ?? 30;
    const archived = query.archived ?? false;
    // A message from someone else that you haven't read
    const unreadMessage = {
      sender_id: { not: currentUserId },
      reads: { none: { user_id: currentUserId } },
      // P3a B7: a message hidden "for me" is not unread
      hides: { none: { user_id: currentUserId } },
      // skip messages in a deleted topic
      OR: [{ topic_id: null }, { topic: { status: 1 } }],
    };

    const [pinnedIds, unreadIds, restIds, total_unread_conversations] =
      await Promise.all([
        query.cursor
          ? []
          : this.shownIds(db, currentUserId, {
              is_archived: archived,
              is_pinned: true,
            }),
        query.cursor
          ? []
          : this.conversationIdsByLastActivity(
              currentUserId,
              {
                is_archived: archived,
                is_pinned: false,
                // P3g A8: a chat marked unread by hand sits with the unread ones
                OR: [
                  { marked_unread_at: { not: null } },
                  { conversation: { messages: { some: unreadMessage } } },
                ],
              },
              undefined,
              undefined,
              db,
            ),
        this.conversationIdsByLastActivity(
          currentUserId,
          {
            is_archived: archived,
            is_pinned: false,
            marked_unread_at: null,
            conversation: { messages: { none: unreadMessage } },
          },
          query.cursor,
          limit,
          db,
        ),
        this.countUnreadConversations(db, currentUserId, {
          is_archived: false,
        }),
      ]);
    const [pinned, unread, rest] = await this.itemsOf(
      db,
      baseUrl,
      currentUserId,
      [pinnedIds, unreadIds, restIds],
    );

    return new ConversationListResponseDto({
      data: [...pinned, ...unread, ...rest],
      next_cursor: rest.length === limit ? rest[rest.length - 1].id : null,
      total_unread_conversations,
    });
  }

  // Only the conversations with unread messages (a message from someone else
  // that you haven't read). Same response, order and paging as listConversations.
  listUnreadConversations(
    currentUserId: string,
    query: ListConversationsQueryDto,
  ): Promise<ConversationListResponseDto> {
    return this.listRead(currentUserId, (db, baseUrl) =>
      this.listUnreadConversationsIn(db, baseUrl, currentUserId, query),
    );
  }

  private async listUnreadConversationsIn(
    db: Prisma.TransactionClient,
    baseUrl: string,
    currentUserId: string,
    query: ListConversationsQueryDto,
  ): Promise<ConversationListResponseDto> {
    const limit = query.take ?? 30;
    const archived = query.archived ?? false;

    const items = await this.buildConversationListItems(
      db,
      baseUrl,
      currentUserId,
      {
        is_archived: archived,
        ...(query.cursor ? { conversation_id: { lt: query.cursor } } : {}),
        ...unreadMembership(currentUserId),
      },
      [{ is_pinned: 'desc' }, { conversation_id: 'desc' }],
      limit,
    );

    const next_cursor =
      items.length === limit ? items[items.length - 1].id : null;

    const total_unread_conversations = await this.countUnreadConversations(
      db,
      currentUserId,
      { is_archived: false },
    );

    return new ConversationListResponseDto({
      data: items,
      next_cursor,
      total_unread_conversations,
    });
  }

  // A folder's conversations in the chat-list shape, no archive filter.
  // Page 1 (no cursor): `pinned` in the given order, then unread, then the
  // newest of the rest. The cursor pages through the rest only.
  listConversationsWithPins(
    currentUserId: string,
    ids: { pinned: number[]; unpinned: number[] },
    query: Pick<ListConversationsQueryDto, 'cursor' | 'take'>,
  ): Promise<ConversationListResponseDto> {
    return this.listRead(currentUserId, (db, baseUrl) =>
      this.listConversationsWithPinsIn(db, baseUrl, currentUserId, ids, query),
    );
  }

  private async listConversationsWithPinsIn(
    db: Prisma.TransactionClient,
    baseUrl: string,
    currentUserId: string,
    ids: { pinned: number[]; unpinned: number[] },
    query: Pick<ListConversationsQueryDto, 'cursor' | 'take'>,
  ): Promise<ConversationListResponseDto> {
    const limit = query.take ?? 30;

    const unreadCounts = await this.unreadCountsByConversation(
      currentUserId,
      ids.unpinned,
      db,
    );
    const unreadIds = ids.unpinned.filter((id) => unreadCounts.has(id));
    const restIds = ids.unpinned.filter((id) => !unreadCounts.has(id));

    const [shownPinned, shownUnread, shownRest, total_unread_conversations] =
      await Promise.all([
        query.cursor || ids.pinned.length === 0
          ? []
          : this.shownIds(db, currentUserId, {
              conversation_id: { in: ids.pinned },
            }),
        query.cursor || unreadIds.length === 0
          ? []
          : this.shownIds(db, currentUserId, {
              conversation_id: { in: unreadIds },
            }),
        this.shownIds(
          db,
          currentUserId,
          {
            conversation_id: {
              in: restIds,
              ...(query.cursor ? { lt: query.cursor } : {}),
            },
          },
          limit,
        ),
        this.countUnreadConversations(db, currentUserId, {
          conversation_id: { in: [...ids.pinned, ...ids.unpinned] },
        }),
      ]);
    const [pinned, unread, rest] = await this.itemsOf(
      db,
      baseUrl,
      currentUserId,
      [shownPinned, shownUnread, shownRest],
    );

    // Folder pins, not "All chats" pins, decide is_pinned here
    const pinOrder = new Map(ids.pinned.map((id, index) => [id, index]));
    pinned.sort((a, b) => pinOrder.get(a.id)! - pinOrder.get(b.id)!);
    pinned.forEach((item) => (item.is_pinned = true));
    [...unread, ...rest].forEach((item) => (item.is_pinned = false));

    return new ConversationListResponseDto({
      data: [...pinned, ...unread, ...rest],
      next_cursor: rest.length === limit ? rest[rest.length - 1].id : null,
      total_unread_conversations,
    });
  }

  /**
   * chat-inbox-paging-last-message: the user's matching conversations by last activity, newest first (ties: the
   * newer conversation id). Last activity = the newest message's time (messages_conversation_id_id_idx finds it),
   * else the chat's creation. `cursor` is still a conversation id (the previous page's last one, as the app and
   * the api send it): the page starts after that conversation's place in this order.
   */
  async conversationIdsByLastActivity(
    currentUserId: string,
    where: Prisma.conversation_membersWhereInput,
    cursor?: number,
    take?: number,
    db: Prisma.TransactionClient = this.prismaService,
  ): Promise<number[]> {
    const rows = await db.conversation_members.findMany({
      where: {
        ...where,
        user_id: currentUserId,
        left_at: null,
        ...shownInList(currentUserId),
      },
      select: { conversation_id: true },
    });
    const ids = rows.map((r) => r.conversation_id);
    if (ids.length === 0) return [];
    const lookup = cursor && !ids.includes(cursor) ? [...ids, cursor] : ids;
    const acts = await db.$queryRaw<
      { id: number | bigint; at: Date }[]
    >`SELECT c.id AS id, COALESCE(lm.created_at, c.created_at) AS at
      FROM conversations c
      LEFT JOIN messages lm
        ON lm.id = (SELECT MAX(m.id) FROM messages m WHERE m.conversation_id = c.id)
      WHERE c.id IN (${Prisma.join(lookup)})`;
    const at = new Map(
      acts.map((r) => [Number(r.id), new Date(r.at).getTime()]),
    );
    const key = (id: number) => at.get(id) ?? 0;
    const newer = (a: number, b: number) => key(b) - key(a) || b - a;
    let ordered = [...ids].sort(newer);
    if (cursor) ordered = ordered.filter((id) => newer(cursor, id) < 0);
    return take ? ordered.slice(0, take) : ordered;
  }

  /** The user's matching conversations that show in a list, the newest conversation first. */
  private async shownIds(
    db: Prisma.TransactionClient,
    currentUserId: string,
    where: Prisma.conversation_membersWhereInput,
    take?: number,
  ): Promise<number[]> {
    const rows = await db.conversation_members.findMany({
      where: {
        ...where,
        user_id: currentUserId,
        left_at: null,
        ...shownInList(currentUserId),
      },
      orderBy: { conversation_id: 'desc' },
      take,
      select: { conversation_id: true },
    });
    return rows.map((r) => r.conversation_id);
  }

  /**
   * chat-list-slow: the list items of each group of ids, in the given order. One read for all groups: it was one per
   * group, and the time of a burst is the app's CPU for these queries, not MySQL or connections.
   */
  private async itemsOf(
    db: Prisma.TransactionClient,
    baseUrl: string,
    currentUserId: string,
    groups: number[][],
  ): Promise<ConversationListItemDto[][]> {
    const ids = groups.flat();
    if (ids.length === 0) return groups.map(() => []);
    const items = await this.buildConversationListItems(
      db,
      baseUrl,
      currentUserId,
      { conversation_id: { in: ids } },
      [{ conversation_id: 'desc' }],
    );
    const byId = new Map(items.map((item) => [item.id, item]));
    return groups.map((g) => g.flatMap((id) => byId.get(id) ?? []));
  }

  /** How many of the user's matching conversations have unread messages. */
  private countUnreadConversations(
    db: Prisma.TransactionClient,
    currentUserId: string,
    where: Prisma.conversation_membersWhereInput,
  ): Promise<number> {
    return db.conversation_members.count({
      where: {
        ...where,
        user_id: currentUserId,
        left_at: null,
        ...unreadMembership(currentUserId),
      },
    });
  }

  private async buildConversationListItems(
    db: Prisma.TransactionClient,
    baseUrl: string,
    currentUserId: string,
    where: Prisma.conversation_membersWhereInput,
    orderBy: Prisma.conversation_membersOrderByWithRelationInput[],
    take?: number,
  ): Promise<ConversationListItemDto[]> {
    const memberships = await db.conversation_members.findMany({
      // P3h E3: a chat the user deleted stays out of their lists until a newer message arrives
      where: {
        ...where,
        user_id: currentUserId,
        left_at: null,
        ...shownInList(currentUserId),
      },
      orderBy,
      take,
      include: { conversation: true },
    });
    const ids = memberships.map((m) => m.conversation_id);

    const [unreadCounts, mentionCounts, lastMessages, others] =
      await Promise.all([
        this.unreadCountsByConversation(currentUserId, ids, db),
        this.unreadMentionCountsByConversation(currentUserId, ids, db),
        this.lastMessages(db, currentUserId, ids),
        this.otherMembers(
          db,
          currentUserId,
          memberships
            .filter((m) => m.conversation.type === conversation_type.direct)
            .map((m) => m.conversation_id),
        ),
      ]);
    // conversation_members.user_id already IS the other user's id, so no extra lookup is needed.
    return memberships.map((membership) => {
      const conversation = membership.conversation;

      return new ConversationListItemDto(
        {
          id: conversation.id,
          hash: conversation.hash,
          type: conversation.type,
          name: conversation.name,
          description: conversation.description,
          avatar_url: conversation.avatar_url,
          sender_id: others.get(conversation.id) ?? null,
          created_at: conversation.created_at,
          updated_at: conversation.updated_at,
          last_message: lastMessages.get(conversation.id) ?? null,
          is_muted: membership.is_muted,
          is_archived: membership.is_archived,
          is_pinned: membership.is_pinned,
          unread_count: unreadCounts.get(conversation.id) ?? 0,
          unread_mention_count: mentionCounts.get(conversation.id) ?? 0,
          is_mentions_muted: membership.is_mentions_muted,
          is_marked_unread: membership.marked_unread_at !== null,
          disappear_after_s: chatTimer(conversation),
          request_by: conversation.request_by,
          current_user_id: currentUserId,
        },
        baseUrl,
      );
    });
  }

  /**
   * chat-list-slow: each conversation's last message the user sees. MySQL finds the ids (messages_conversation_id_id_idx,
   * newest first) and only those are read. An include with `take: 1` makes Prisma read every message of every chat in
   * the list and keep one each.
   */
  private async lastMessages(
    db: Prisma.TransactionClient,
    currentUserId: string,
    conversationIds: number[],
  ) {
    const found = conversationIds.length
      ? await db.$queryRaw<{ last_id: number | bigint | null }[]>`
          SELECT (
            SELECT m.id FROM messages m
            WHERE m.conversation_id = c.id
              AND m.erased_at IS NULL
              AND (m.topic_id IS NULL OR EXISTS (
                SELECT 1 FROM conversation_topics t WHERE t.id = m.topic_id AND t.status = 1))
              AND NOT EXISTS (
                SELECT 1 FROM message_hides h WHERE h.message_id = m.id AND h.user_id = ${currentUserId})
            ORDER BY m.id DESC LIMIT 1
          ) AS last_id
          FROM conversations c WHERE c.id IN (${Prisma.join(conversationIds)})`
      : [];
    // none: an empty chat, or one whose messages the user hid (P3a B7) or that expired (T4)
    const ids = found.flatMap((r) => (r.last_id ? [Number(r.last_id)] : []));
    const rows = ids.length
      ? await db.messages.findMany({
          where: { id: { in: ids } },
          include: {
            replied_message: true,
            attachments: true,
            reactions: true,
            sticker: STICKER_INCLUDE,
          },
        })
      : [];
    return new Map(rows.map((m) => [m.conversation_id, m]));
  }

  /** The other person of each direct conversation. A group's members are not read for a list. */
  private async otherMembers(
    db: Prisma.TransactionClient,
    currentUserId: string,
    directIds: number[],
  ): Promise<Map<number, string>> {
    if (directIds.length === 0) return new Map();
    const rows = await db.conversation_members.findMany({
      where: {
        conversation_id: { in: directIds },
        user_id: { not: currentUserId },
      },
      orderBy: { id: 'desc' }, // the first member wins, as before
      select: { conversation_id: true, user_id: true },
    });
    return new Map(rows.map((r) => [r.conversation_id, r.user_id]));
  }

  // Count unread messages in each of the given conversations for the current user.
  // P3g A8: a chat marked unread by hand is in the map too (0 when no message is unread), so
  // `has(id)` = "counts as unread" for badges, folder order and "read all".
  async unreadCountsByConversation(
    currentUserId: string,
    conversationIds: number[],
    db: Prisma.TransactionClient = this.prismaService,
  ): Promise<Map<number, number>> {
    if (conversationIds.length === 0) return new Map();

    const marked = await db.conversation_members.findMany({
      where: {
        user_id: currentUserId,
        left_at: null,
        conversation_id: { in: conversationIds },
        marked_unread_at: { not: null },
      },
      select: { conversation_id: true },
    });
    const grouped = await db.messages.groupBy({
      by: ['conversation_id'],
      where: {
        conversation_id: { in: conversationIds },
        sender_id: { not: currentUserId },
        reads: { none: { user_id: currentUserId } },
        hides: { none: { user_id: currentUserId } },
        erased_at: null,
        // skip messages in a deleted topic
        OR: [{ topic_id: null }, { topic: { status: 1 } }],
      },
      _count: { _all: true },
    });

    const counts = new Map(
      grouped.map((row) => [row.conversation_id, row._count._all]),
    );
    for (const m of marked)
      if (!counts.has(m.conversation_id)) counts.set(m.conversation_id, 0);
    return counts;
  }

  /** Pb1: unread messages that mention the user, per conversation (deleted messages and deleted topics skipped). */
  async unreadMentionCountsByConversation(
    currentUserId: string,
    conversationIds: number[],
    db: Prisma.TransactionClient = this.prismaService,
  ): Promise<Map<number, number>> {
    if (conversationIds.length === 0) return new Map();
    const rows = await db.message_mentions.groupBy({
      by: ['conversation_id', 'message_id'],
      where: {
        conversation_id: { in: conversationIds },
        mentioned_user_id: currentUserId,
        read_at: null,
        message: {
          deleted_at: null,
          hides: { none: { user_id: currentUserId } },
          OR: [{ topic_id: null }, { topic: { status: 1 } }],
        },
      },
    });
    const out = new Map<number, number>();
    for (const r of rows)
      out.set(r.conversation_id, (out.get(r.conversation_id) ?? 0) + 1);
    return out;
  }

  async updateConversationSettings(
    currentUserId: string,
    conversationHash: string,
    dto: UpdateConversationSettingsDto,
  ): Promise<ConversationSettingsDto> {
    const conversation = await this.assertMembership(
      conversationHash,
      currentUserId,
    );
    // assertMembership has already checked the user is an active member.
    const member = conversation.members.find(
      (m) => m.user_id === currentUserId && !m.left_at,
    )!;

    const updated = await this.prismaService.conversation_members.update({
      where: { id: member.id },
      data: {
        ...(dto.is_muted !== undefined ? { is_muted: dto.is_muted } : {}),
        ...(dto.is_mentions_muted !== undefined
          ? { is_mentions_muted: dto.is_mentions_muted }
          : {}),
        ...(dto.is_archived !== undefined
          ? { is_archived: dto.is_archived }
          : {}),
        ...(dto.is_pinned !== undefined
          ? {
              is_pinned: dto.is_pinned,
              pinned_at: dto.is_pinned ? new Date() : null,
            }
          : {}),
        ...(dto.is_marked_unread !== undefined
          ? {
              marked_unread_at: dto.is_marked_unread
                ? (member.marked_unread_at ?? new Date())
                : null,
            }
          : {}),
      },
    });

    return this.notifySettingsUpdated(currentUserId, conversationHash, updated);
  }

  /** P3g A8: reading the chat ends "mark as unread"; the user's other devices hear it. No-op when not marked. */
  async clearMarkedUnread(
    currentUserId: string,
    conversation: {
      hash: string;
      members: Pick<
        conversation_members,
        'id' | 'user_id' | 'left_at' | 'marked_unread_at'
      >[];
    },
  ): Promise<void> {
    const member = conversation.members.find(
      (m) => m.user_id === currentUserId && !m.left_at,
    );
    if (!member?.marked_unread_at) return;
    const { count } = await this.prismaService.conversation_members.updateMany({
      where: { id: member.id, marked_unread_at: { not: null } },
      data: { marked_unread_at: null },
    });
    if (!count) return;
    const updated = await this.prismaService.conversation_members.findUnique({
      where: { id: member.id },
    });
    if (updated)
      this.notifySettingsUpdated(currentUserId, conversation.hash, updated);
  }

  // Pin a conversation in "All chats". Already pinned: nothing changes.
  async pinConversation(
    currentUserId: string,
    conversationHash: string,
  ): Promise<ConversationMessageResponseDto> {
    const conversation = await this.assertMembership(
      conversationHash,
      currentUserId,
    );
    // assertMembership has already checked the user is an active member.
    const member = conversation.members.find(
      (m) => m.user_id === currentUserId && !m.left_at,
    )!;

    if (!member.is_pinned) {
      const updated = await this.prismaService.conversation_members.update({
        where: { id: member.id },
        data: { is_pinned: true, pinned_at: new Date() },
      });
      this.notifySettingsUpdated(currentUserId, conversationHash, updated);
    }

    return new ConversationMessageResponseDto(
      'Conversation pinned!||បានខ្ទាស់ការសន្ទនារួចរាល់!',
    );
  }

  // Unpin a conversation in "All chats". Not pinned: nothing changes.
  async unpinConversation(
    currentUserId: string,
    conversationHash: string,
  ): Promise<ConversationMessageResponseDto> {
    const conversation = await this.assertMembership(
      conversationHash,
      currentUserId,
    );
    // assertMembership has already checked the user is an active member.
    const member = conversation.members.find(
      (m) => m.user_id === currentUserId && !m.left_at,
    )!;

    if (member.is_pinned) {
      const updated = await this.prismaService.conversation_members.update({
        where: { id: member.id },
        data: { is_pinned: false, pinned_at: null },
      });
      this.notifySettingsUpdated(currentUserId, conversationHash, updated);
    }

    return new ConversationMessageResponseDto(
      'Conversation unpinned!||បានដោះខ្ទាស់ការសន្ទនារួចរាល់!',
    );
  }

  // Self-only setting — broadcast to this user's other devices, never the
  // rest of the conversation (nobody else needs to know you muted them).
  private notifySettingsUpdated(
    currentUserId: string,
    conversationHash: string,
    member: Pick<
      conversation_members,
      'is_muted' | 'is_archived' | 'is_pinned' | 'pinned_at'
    > & {
      is_mentions_muted?: boolean;
      marked_unread_at?: Date | null;
    },
  ): ConversationSettingsDto {
    const response = new ConversationSettingsDto({
      conversation_hash: conversationHash,
      is_muted: member.is_muted,
      is_archived: member.is_archived,
      is_pinned: member.is_pinned,
      pinned_at: member.pinned_at,
      is_mentions_muted: member.is_mentions_muted,
      is_marked_unread: !!member.marked_unread_at,
    });

    this.chatEventsService.safeBroadcast(() =>
      this.chatEventsService.notifyUser(
        currentUserId,
        'conversation:settings_updated',
        response,
      ),
    );

    return response;
  }

  async listContactUserIds(userId: string): Promise<string[]> {
    const contacts = await this.prismaService.conversation_members.findMany({
      where: {
        left_at: null,
        user_id: { not: userId },
        conversation: {
          members: { some: { user_id: userId, left_at: null } },
        },
      },
      select: { user_id: true },
      distinct: ['user_id'],
    });

    return contacts.map((member) => member.user_id);
  }

  /**
   * sec-oms-11b: while a chat request is pending (request_by set by the trusted client), the requester may
   * add no content to that conversation: no message, file, edit, reaction, forward or call. The receiver
   * can still answer. Only the trusted client (Basic auth) opens or accepts a request.
   */
  assertNotPendingRequester(
    conversation: { request_by?: string | null },
    userId: string,
  ): void {
    if (conversation.request_by && conversation.request_by === userId)
      throw new ForbiddenException(
        'Wait until your chat request is accepted!||សូមរង់ចាំរហូតដល់សំណើជជែករបស់អ្នកត្រូវបានទទួល!',
      );
  }

  /**
   * sec-oms-11b (trusted client only): open or re-open a chat request from sender to receiver. The direct
   * conversation is created or resumed, the sender becomes the pending requester and the client's fixed
   * opener is the only message written. Both users must belong to the calling client.
   */
  async openRequest(
    oauthClientId: number,
    dto: {
      sender_id: string;
      receiver_id: string;
      message: string;
      hold?: boolean;
    },
  ): Promise<ConversationResponseDto> {
    // sec-oms-11d: hold:false (same organisation) opens without a request hold; it never lifts a hold
    // and a pending requester still adds nothing
    const hold = dto.hold !== false;
    if (dto.sender_id === dto.receiver_id)
      throw new BadRequestException(
        'You cannot start a conversation with yourself!||អ្នកមិនអាចជជែកជាមួយខ្លួនឯងបានទេ!',
      );
    const [sender, receiver] = await Promise.all([
      this.findOrCreateClientUser(dto.sender_id, oauthClientId),
      this.findOrCreateClientUser(dto.receiver_id, oauthClientId),
    ]);
    await this.blocksService.assertNotBlocked(sender.id, receiver.id);

    const directConversation = await this.findOrCreateDirectConversation(
      sender.id,
      receiver.id,
    );
    if (!hold) this.assertNotPendingRequester(directConversation, sender.id);

    // chat-direct-conv-tx-timeout: members exist (findOrCreateDirectConversation); the hold and the opener
    // are written together in one batch transaction, never an interactive one
    const { conversation, message } = await withTxRetry(async () => {
      const opener = this.prismaService.messages.create({
        data: {
          hash: generateHash(),
          conversation_id: directConversation.id,
          sender_id: sender.id,
          type: message_type.text,
          ...encryptMessageContent(dto.message),
          expires_at: expiryFor(directConversation),
        },
      });
      if (!hold)
        return { conversation: directConversation, message: await opener };
      const [conversation, message] = await this.prismaService.$transaction([
        this.prismaService.conversations.update({
          where: { id: directConversation.id },
          data: { request_by: sender.id },
        }),
        opener,
      ]);
      return { conversation, message };
    });

    const baseUrl = await this.settingService.getFileBaseUrl(dto.sender_id);
    const response = new ConversationResponseDto(
      {
        id: conversation.id,
        hash: conversation.hash,
        type: conversation.type,
        sender_id: receiver.id,
        message,
        created_at: conversation.created_at,
        updated_at: conversation.updated_at,
      },
      baseUrl,
    );

    this.chatEventsService.safeBroadcast(() =>
      this.chatEventsService.notifyUser(receiver.id, 'conversation_started', {
        ...response,
        sender_id: sender.id,
      }),
    );

    return response;
  }

  /**
   * sec-oms-11b (trusted client only): the receiver accepted; the requester may chat freely again.
   * Idempotent once accepted. The requester can never accept its own request.
   */
  async acceptRequest(
    oauthClientId: number,
    conversationHash: string,
    receiverId: string,
  ): Promise<{ hash: string; accepted: true }> {
    const conversation = await this.prismaService.conversations.findUnique({
      where: { hash: conversationHash },
      include: { members: { include: { user: true } } },
    });
    const receiver = conversation?.members.find(
      (m) =>
        m.user_id === receiverId &&
        !m.left_at &&
        m.user?.oauth_client_id === oauthClientId,
    );
    if (
      !conversation ||
      conversation.type !== conversation_type.direct ||
      !receiver
    )
      throw new NotFoundException(
        'Conversation not found!||រកមិនឃើញការសន្ទនា!',
      );
    if (conversation.request_by === receiverId)
      throw new ForbiddenException(
        'Only the receiver can accept this request!||មានតែអ្នកទទួលទេដែលអាចទទួលសំណើនេះ!',
      );
    if (conversation.request_by)
      await this.prismaService.conversations.update({
        where: { id: conversation.id },
        data: { request_by: null },
      });
    return { hash: conversation.hash, accepted: true };
  }

  async assertMembership(conversationHash: string, userId: string) {
    const conversation = await this.prismaService.conversations.findUnique({
      where: { hash: conversationHash },
      include: { members: { include: { user: true } } },
    });

    if (!conversation)
      throw new NotFoundException(
        'Conversation not found!||រកមិនឃើញការសន្ទនា!',
      );

    const isMember = conversation.members.some(
      (member) => member.user_id === userId && !member.left_at,
    );

    if (!isMember)
      throw new ForbiddenException(
        'You are not a member of this conversation!||អ្នកមិនមែនជាសមាជិកនៃការសន្ទនានេះទេ!',
      );

    return conversation;
  }

  async createGroupConversation(
    currentUserId: string,
    dto: CreateGroupConversationDto,
  ): Promise<GroupConversationResponseDto> {
    const memberIds = [...new Set(dto.member_user_ids)].filter(
      (id) => id !== currentUserId,
    );

    if (memberIds.length === 0)
      throw new BadRequestException(
        'A group needs at least one other member!||ក្រុមត្រូវការសមាជិកយ៉ាងហោចណាស់ម្នាក់ទៀត!',
      );

    await this.assertAcceptedContacts(currentUserId, memberIds);
    await this.assertUsersExist(memberIds);

    const conversation = await this.prismaService.$transaction(async (tx) => {
      const created = await tx.conversations.create({
        data: {
          hash: generateHash(),
          type: conversation_type.group,
          name: dto.name,
          description: dto.description,
          avatar_url: dto.avatar_url,
          created_by: currentUserId,
        },
      });

      await tx.conversation_members.createMany({
        data: [
          {
            conversation_id: created.id,
            user_id: currentUserId,
            role: conversation_member_role.owner,
          },
          ...memberIds.map((user_id) => ({
            conversation_id: created.id,
            user_id,
            role: conversation_member_role.member,
          })),
        ],
      });

      return tx.conversations.findUniqueOrThrow({
        where: { id: created.id },
        include: { members: { include: { user: true } } },
      });
    });

    const response = new GroupConversationResponseDto(conversation);

    this.chatEventsService.safeBroadcast(() =>
      this.chatEventsService.notifyUsers(memberIds, 'group:created', response),
    );

    // B2: the creator's own answer opens the photo through its file ticket (the broadcast keeps the stored path)
    return new GroupConversationResponseDto(
      conversation,
      await this.settingService.getFileBaseUrl(currentUserId),
    );
  }

  async updateGroupInfo(
    currentUserId: string,
    conversationHash: string,
    dto: UpdateGroupDto,
  ): Promise<GroupConversationResponseDto> {
    const conversation = await this.assertMembership(
      conversationHash,
      currentUserId,
    );
    this.assertGroupType(conversation);
    this.assertGroupRight(
      conversation,
      currentUserId,
      'change_info',
      'change_info',
    );

    const fields = (['name', 'description', 'avatar_url'] as const).filter(
      (f) => dto[f] !== undefined && dto[f] !== conversation[f],
    );
    const updated = await runWithAdminLog(
      this.prismaService,
      (db) =>
        db.conversations.update({
          where: { id: conversation.id },
          data: {
            ...(dto.name !== undefined ? { name: dto.name } : {}),
            ...(dto.description !== undefined
              ? { description: dto.description }
              : {}),
            ...(dto.avatar_url !== undefined
              ? { avatar_url: dto.avatar_url }
              : {}),
          },
          include: { members: { include: { user: true } } },
        }),
      () =>
        fields.length
          ? {
              conversation_id: conversation.id,
              actor_id: currentUserId,
              action: 'info_changed',
              details: {
                old: Object.fromEntries(
                  fields.map((f) => [f, conversation[f] ?? null]),
                ),
                new: Object.fromEntries(fields.map((f) => [f, dto[f] ?? null])),
              },
            }
          : null,
    );

    const response = new GroupConversationResponseDto(updated);

    this.chatEventsService.safeBroadcast(() =>
      this.chatEventsService.broadcastToConversation(
        conversationHash,
        this.activeMemberIds(updated),
        'group:updated',
        response,
      ),
    );

    // B2: as for create, the caller's answer carries its own file ticket
    return new GroupConversationResponseDto(
      updated,
      await this.settingService.getFileBaseUrl(currentUserId),
    );
  }

  async listGroupMembers(
    currentUserId: string,
    conversationHash: string,
  ): Promise<GroupMemberDto[]> {
    const conversation = await this.assertMembership(
      conversationHash,
      currentUserId,
    );

    // P4e F10: owner and admins also see who is restricted, what is taken away, and until when
    const me = conversation.members.find(
      (m) => m.user_id === currentUserId && !m.left_at,
    );
    const showRestrictions =
      groupAdminEnabled() &&
      (me?.role === conversation_member_role.owner ||
        me?.role === conversation_member_role.admin);
    const now = new Date();
    return conversation.members
      .filter((member) => !member.left_at)
      .map((member) => {
        const dto = new GroupMemberDto(member);
        const denied = showRestrictions ? deniedNow(member, now) : 0;
        if (denied)
          dto.restriction = {
            permissions: permsView(ALL_MEMBER_PERMS & ~denied),
            until: member.restricted_until ?? null,
          };
        return dto;
      });
  }

  async addGroupMembers(
    currentUserId: string,
    conversationHash: string,
    dto: AddGroupMembersDto,
  ): Promise<GroupMemberDto[]> {
    chatRateLimiter.assert('invite', currentUserId);
    const conversation = await this.assertMembership(
      conversationHash,
      currentUserId,
    );
    this.assertGroupType(conversation);
    this.assertGroupRight(
      conversation,
      currentUserId,
      'invite_users',
      'invite_users',
    );

    const activeIds = new Set(this.activeMemberIds(conversation));
    const newIds = [...new Set(dto.member_user_ids)].filter(
      (id) => !activeIds.has(id),
    );

    if (newIds.length === 0)
      throw new BadRequestException(
        'No new members to add!||គ្មានសមាជិកថ្មីត្រូវបន្ថែមទេ!',
      );

    const flag = groupAdminEnabled();
    // P4e F10: a banned user is not added back until the ban is lifted or runs out
    const banned = flag
      ? conversation.members
          .filter((m) => newIds.includes(m.user_id) && isBannedNow(m))
          .map((m) => m.user_id)
      : [];
    if (banned.length)
      throw new ForbiddenException({
        statusCode: 403,
        code: 'USER_BANNED',
        user_ids: banned,
        message:
          'A banned user cannot be added back!||មិនអាចបន្ថែមអ្នកប្រើប្រាស់ដែលត្រូវបានហាមឃាត់វិញបានទេ!',
      });

    await this.assertAcceptedContacts(currentUserId, newIds);
    await this.assertUsersExist(newIds);

    const joinedAt = new Date();
    // A former member comes back on their own row: a new row would hit @@unique([conversation_id, user_id]) (P2002, a
    // 500 before). A bug fix, so not behind CHAT_GROUP_ADMIN (PM 2026-12-05).
    const returning = new Set(
      conversation.members
        .filter((m) => newIds.includes(m.user_id) && m.left_at)
        .map((m) => m.user_id),
    );
    const fresh = newIds.filter((id) => !returning.has(id));

    await runWithAdminLog(
      this.prismaService,
      async (db) => {
        if (returning.size)
          await db.conversation_members.updateMany({
            where: {
              conversation_id: conversation.id,
              user_id: { in: [...returning] },
            },
            data: {
              left_at: null,
              role: conversation_member_role.member,
              joined_at: joinedAt,
              admin_rights: null,
              promoted_by: null,
              banned_at: null,
              banned_by: null,
              banned_until: null,
            },
          });
        if (fresh.length)
          await db.conversation_members.createMany({
            data: fresh.map((user_id) => ({
              conversation_id: conversation.id,
              user_id,
              role: conversation_member_role.member,
              joined_at: joinedAt,
            })),
          });
      },
      () =>
        newIds.map((user_id) => ({
          conversation_id: conversation.id,
          actor_id: currentUserId,
          action: 'member_added' as const,
          target_user_id: user_id,
        })),
    );

    const existingMembers = conversation.members
      .filter((member) => !member.left_at)
      .map((member) => new GroupMemberDto(member));
    const newMembers = newIds.map(
      (user_id) =>
        new GroupMemberDto({
          user_id,
          role: conversation_member_role.member,
          nickname: null,
          joined_at: joinedAt,
        }),
    );

    this.chatEventsService.safeBroadcast(() =>
      this.chatEventsService.broadcastToConversation(
        conversationHash,
        [...activeIds, ...newIds],
        'member:added',
        {
          conversation_hash: conversationHash,
          added_by: currentUserId,
          member_user_ids: newIds,
        },
      ),
    );

    return [...existingMembers, ...newMembers];
  }

  async removeGroupMember(
    currentUserId: string,
    conversationHash: string,
    targetUserId: string,
  ): Promise<void> {
    const conversation = await this.assertMembership(
      conversationHash,
      currentUserId,
    );
    this.assertGroupType(conversation);

    const targetMember = conversation.members.find(
      (member) => member.user_id === targetUserId && !member.left_at,
    );

    if (!targetMember)
      throw new NotFoundException(
        'That user is not a member of this group!||អ្នកប្រើប្រាស់នេះមិនមែនជាសមាជិកនៃក្រុមនេះទេ!',
      );

    const isSelf = targetUserId === currentUserId;

    if (!isSelf) {
      this.assertGroupRight(conversation, currentUserId, 'ban_users');

      if (targetMember.role === conversation_member_role.owner)
        throw new ForbiddenException(
          'The group owner cannot be removed!||ម្ចាស់ក្រុមមិនអាចត្រូវបានដកចេញបានទេ!',
        );

      const actingMember = conversation.members.find(
        (member) => member.user_id === currentUserId,
      );

      if (
        targetMember.role === conversation_member_role.admin &&
        actingMember?.role !== conversation_member_role.owner
      )
        throw new ForbiddenException(
          'Only the group owner can remove an admin!||មានតែម្ចាស់ក្រុមទេដែលអាចដកអ្នកគ្រប់គ្រងចេញបាន!',
        );
    }

    const isOwnerLeaving =
      isSelf && targetMember.role === conversation_member_role.owner;
    const remainingActiveMembers = conversation.members.filter(
      (member) => member.user_id !== targetUserId && !member.left_at,
    );
    const hasRemainingOwner = remainingActiveMembers.some(
      (member) => member.role === conversation_member_role.owner,
    );

    const successor =
      isOwnerLeaving && !hasRemainingOwner
        ? this.findOwnerSuccessor(remainingActiveMembers)
        : null;

    await this.prismaService.$transaction(async (tx) => {
      await tx.conversation_members.update({
        where: { id: targetMember.id },
        data: { left_at: new Date() },
      });

      if (successor)
        await tx.conversation_members.update({
          where: { id: successor.id },
          data: { role: conversation_member_role.owner },
        });

      // P4e F9: a removal by an admin, and an owner handed on, go in the admin log (a member leaving does not)
      if (groupAdminEnabled())
        await writeAdminLog(tx, [
          ...(isSelf
            ? []
            : [
                {
                  conversation_id: conversation.id,
                  actor_id: currentUserId,
                  action: 'member_removed' as const,
                  target_user_id: targetUserId,
                },
              ]),
          ...(successor
            ? [
                {
                  conversation_id: conversation.id,
                  actor_id: currentUserId,
                  action: 'role_changed' as const,
                  target_user_id: successor.user_id,
                  details: {
                    old: successor.role,
                    new: conversation_member_role.owner,
                    reason: 'owner_left',
                  },
                },
              ]
            : []),
        ]);
    });

    // sec P3 #2: out of the room before anything else is broadcast there
    this.chatEventsService.safeBroadcast(() =>
      this.chatEventsService.leaveConversationRoom(
        conversationHash,
        targetUserId,
      ),
    );

    this.chatEventsService.safeBroadcast(() =>
      this.chatEventsService.broadcastToConversation(
        conversationHash,
        this.activeMemberIds(conversation),
        'member:removed',
        {
          conversation_hash: conversationHash,
          user_id: targetUserId,
          removed_by: currentUserId,
        },
      ),
    );

    if (successor)
      this.chatEventsService.safeBroadcast(() =>
        this.chatEventsService.broadcastToConversation(
          conversationHash,
          this.activeMemberIds(conversation),
          'member:role_updated',
          {
            conversation_hash: conversationHash,
            user_id: successor.user_id,
            role: conversation_member_role.owner,
          },
        ),
      );
  }

  async updateMemberRole(
    currentUserId: string,
    conversationHash: string,
    targetUserId: string,
    dto: UpdateMemberRoleDto,
  ): Promise<GroupMemberDto> {
    const conversation = await this.assertMembership(
      conversationHash,
      currentUserId,
    );
    this.assertGroupType(conversation);

    const actingMember = conversation.members.find(
      (member) => member.user_id === currentUserId && !member.left_at,
    );
    const flag = groupAdminEnabled();
    const isOwner = actingMember?.role === conversation_member_role.owner;
    // P4e F3: an admin with add_admins may make admins too (and undo the ones they made)
    const canPromote =
      isOwner ||
      (flag && (rightsOf(actingMember) & rightBit('add_admins')) !== 0);

    if (!canPromote)
      throw new ForbiddenException(
        'Only the group owner can change member roles!||មានតែម្ចាស់ក្រុមទេដែលអាចផ្លាស់ប្តូរតួនាទីសមាជិកបាន!',
      );

    if (targetUserId === currentUserId)
      throw new BadRequestException(
        "You can't change your own role!||អ្នកមិនអាចផ្លាស់ប្តូរតួនាទីខ្លួនឯងបានទេ!",
      );

    const targetMember = conversation.members.find(
      (member) => member.user_id === targetUserId && !member.left_at,
    );

    if (!targetMember)
      throw new NotFoundException(
        'That user is not a member of this group!||អ្នកប្រើប្រាស់នេះមិនមែនជាសមាជិកនៃក្រុមនេះទេ!',
      );

    // P4e F3: one owner only (the owner leaving hands the group on); this route never makes a second one
    if (flag && dto.role === conversation_member_role.owner)
      throw new ForbiddenException({
        statusCode: 403,
        code: 'ROLE_OWNER_DENIED',
        message:
          'A member cannot be made the owner here!||មិនអាចតែងតាំងសមាជិកជាម្ចាស់ក្រុមនៅទីនេះបានទេ!',
      });

    if (
      flag &&
      !isOwner &&
      (targetMember.role === conversation_member_role.owner ||
        (targetMember.role === conversation_member_role.admin &&
          targetMember.promoted_by !== currentUserId))
    )
      throw new ForbiddenException({
        statusCode: 403,
        code: 'ROLE_TARGET_DENIED',
        message:
          'You can only change admins you promoted!||អ្នកអាចផ្លាស់ប្តូរបានតែអ្នកគ្រប់គ្រងដែលអ្នកបានតែងតាំងប៉ុណ្ណោះ!',
      });

    const becomesAdmin =
      dto.role === conversation_member_role.admin &&
      targetMember.role !== conversation_member_role.admin;
    const rightsData = !flag
      ? {}
      : becomesAdmin
        ? {
            promoted_by: currentUserId,
            // an admin hands on only rights they hold themselves
            admin_rights: isOwner
              ? null
              : DEFAULT_ADMIN_RIGHTS & rightsOf(actingMember),
          }
        : dto.role !== conversation_member_role.admin
          ? { promoted_by: null, admin_rights: null }
          : {};

    const updated = await runWithAdminLog(
      this.prismaService,
      (db) =>
        db.conversation_members.update({
          where: { id: targetMember.id },
          data: { role: dto.role, ...rightsData },
          include: { user: true },
        }),
      () =>
        targetMember.role === dto.role
          ? null
          : {
              conversation_id: conversation.id,
              actor_id: currentUserId,
              action: 'role_changed',
              target_user_id: targetUserId,
              details: { old: targetMember.role, new: dto.role },
            },
    );

    this.chatEventsService.safeBroadcast(() =>
      this.chatEventsService.broadcastToConversation(
        conversationHash,
        this.activeMemberIds(conversation),
        'member:role_updated',
        {
          conversation_hash: conversationHash,
          user_id: targetUserId,
          role: dto.role,
        },
      ),
    );

    return new GroupMemberDto(updated);
  }

  /** sec-oms-11d: the actor's own client flag, read from the DB (never from the request). */
  private async firstContactServerOnly(userId: string): Promise<boolean> {
    const user = await this.prismaService.users.findUnique({
      where: { id: userId },
      select: { oauth_client: { select: { first_contact_server_only: true } } },
    });
    return user?.oauth_client?.first_contact_server_only === true;
  }

  /** sec-oms-11d: one refusal for every case (unknown user, no conversation, not a contact). */
  private firstContactForbidden(): ForbiddenException {
    return new ForbiddenException(
      'Send a contact request from the app first!||សូមផ្ញើសំណើទំនាក់ទំនងពីកម្មវិធីជាមុនសិន!',
    );
  }

  private async hasDirectConversation(
    userId: string,
    otherId: string,
  ): Promise<boolean> {
    const found = await this.prismaService.conversations.findFirst({
      where: {
        direct_key: directConversationKey(userId, otherId),
        type: conversation_type.direct,
        members: { some: { user_id: userId, left_at: null } },
      },
      select: { id: true },
    });
    return !!found;
  }

  /**
   * sec-oms-11d: with the client flag ON, a group may hold only the actor's accepted contacts: users
   * with a direct conversation with the actor and no pending request (request_by null).
   */
  private async assertAcceptedContacts(
    userId: string,
    memberIds: string[],
  ): Promise<void> {
    if (!(await this.firstContactServerOnly(userId))) return;
    const rows = await this.prismaService.conversations.findMany({
      where: {
        type: conversation_type.direct,
        request_by: null,
        direct_key: {
          in: memberIds.map((id) => directConversationKey(userId, id)),
        },
        members: { some: { user_id: userId, left_at: null } },
      },
      select: { direct_key: true },
    });
    const keys = new Set(rows.map((row) => row.direct_key));
    if (memberIds.some((id) => !keys.has(directConversationKey(userId, id))))
      throw this.firstContactForbidden();
  }

  private async findOrCreateUser(userId: string, oauthClientId: number | null) {
    const existing = await this.prismaService.users.findUnique({
      where: { id: userId },
    });

    if (existing) return existing;

    try {
      return await this.prismaService.users.create({
        data: { id: userId, oauth_client_id: oauthClientId },
      });
    } catch (error) {
      if (!isUniqueConstraintViolation(error)) throw error;
      return this.prismaService.users.findUniqueOrThrow({
        where: { id: userId },
      });
    }
  }

  /** sec-oms-11b: a user of this client (created on first use); a user of another client is refused. */
  private async findOrCreateClientUser(userId: string, oauthClientId: number) {
    const user = await this.findOrCreateUser(userId, oauthClientId);
    if (user.oauth_client_id !== oauthClientId)
      throw new NotFoundException(
        `User(s) not found: ${userId}||រកមិនឃើញអ្នកប្រើប្រាស់មួយចំនួន!`,
      );
    return user;
  }

  /**
   * The direct conversation of two users, made once with both members in one write (unique direct_key).
   * chat-direct-conv-tx-timeout: a start that finds it writes no member rows, so concurrent starts do not
   * deadlock on the same INSERT IGNORE; a loser of the create race (P2002) reads the winner's row. A
   * conversation missing a member (rows from before this change) gets it added once, skipping duplicates.
   */
  private async findOrCreateDirectConversation(
    userIdA: string,
    userIdB: string,
  ): Promise<conversations> {
    const key = directConversationKey(userIdA, userIdB);
    const withMembers = { members: { select: { user_id: true } } } as const;

    let conversation: conversations & { members: { user_id: string }[] };
    try {
      conversation = await this.prismaService.conversations.upsert({
        where: { direct_key: key },
        update: {},
        create: {
          hash: generateHash(),
          type: conversation_type.direct,
          created_by: userIdA,
          direct_key: key,
          members: {
            create: [{ user_id: userIdA }, { user_id: userIdB }],
          },
        },
        include: withMembers,
      });
    } catch (error) {
      if (!isUniqueConstraintViolation(error)) throw error;
      conversation = await this.prismaService.conversations.findUniqueOrThrow({
        where: { direct_key: key },
        include: withMembers,
      });
    }

    const { members, ...row } = conversation;
    const have = new Set(members.map((m) => m.user_id));
    const missing = [userIdA, userIdB].filter((id) => !have.has(id));
    if (missing.length)
      await withTxRetry(() =>
        this.prismaService.conversation_members.createMany({
          data: missing.map((user_id) => ({
            conversation_id: row.id,
            user_id,
          })),
          skipDuplicates: true,
        }),
      );
    return row;
  }

  private async assertUsersExist(userIds: string[]): Promise<void> {
    const found = await this.prismaService.users.findMany({
      where: { id: { in: userIds } },
      select: { id: true },
    });

    if (found.length === userIds.length) return;

    const foundIds = new Set(found.map((user) => user.id));
    const missing = userIds.filter((id) => !foundIds.has(id));

    throw new NotFoundException(
      `User(s) not found: ${missing.join(', ')}||រកមិនឃើញអ្នកប្រើប្រាស់មួយចំនួន!`,
    );
  }

  assertGroupType(conversation: ConversationWithMembers): void {
    if (conversation.type !== conversation_type.group)
      throw new BadRequestException(
        'This only applies to group conversations!||នេះអនុវត្តតែចំពោះការសន្ទនាជាក្រុមប៉ុណ្ណោះ!',
      );
  }

  assertGroupAdmin(
    conversation: ConversationWithMembers,
    userId: string,
  ): void {
    const member = conversation.members.find(
      (m) => m.user_id === userId && !m.left_at,
    );

    const isAdmin =
      member?.role === conversation_member_role.owner ||
      member?.role === conversation_member_role.admin;

    if (!isAdmin)
      throw new ForbiddenException(
        'Only a group owner or admin can do this!||មានតែម្ចាស់ក្រុម ឬអ្នកគ្រប់គ្រងទេដែលអាចធ្វើវាបាន!',
      );
  }

  /**
   * P4e F3: may this member do it? An admin right, or (for change_info, invite_users, pin_messages) a member
   * permission of the group. CHAT_GROUP_ADMIN off: the check from before (owner or admin).
   */
  assertGroupRight(
    conversation: ConversationWithMembers,
    userId: string,
    right: AdminRight,
    memberPerm?: MemberPerm,
  ): void {
    if (!groupAdminEnabled())
      return this.assertGroupAdmin(conversation, userId);
    assertRightIn(conversation, userId, right, memberPerm);
  }

  /** P4e F3: see assertCanSendIn (kept here for callers that hold this service). */
  assertCanSend(
    conversation: ConversationWithMembers,
    userId: string,
    needs: MemberPerm[],
  ): void {
    assertCanSendIn(conversation, userId, needs);
  }

  private findOwnerSuccessor(
    candidates: ConversationWithMembers['members'],
  ): ConversationWithMembers['members'][number] | null {
    const byTenure = [...candidates].sort(
      (a, b) => a.joined_at.getTime() - b.joined_at.getTime(),
    );

    return (
      byTenure.find(
        (member) => member.role === conversation_member_role.admin,
      ) ??
      byTenure.find(
        (member) => member.role === conversation_member_role.member,
      ) ??
      null
    );
  }

  private activeMemberIds(conversation: ConversationWithMembers): string[] {
    return conversation.members
      .filter((member) => !member.left_at)
      .map((member) => member.user_id);
  }
}
