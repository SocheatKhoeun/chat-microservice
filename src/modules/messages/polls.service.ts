import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../core/services/prisma/prisma.service';
import { ChatEventsService } from '../../common/services/chat-events/chat-events.service';
import { ConversationsService } from '../conversations/conversations.service';
import { chatRateLimiter } from '../../common/services/rate-limit/rate-limit';
import { encryptMessageContent } from '../../common/utils/message-crypto.util';
import { isUniqueConstraintViolation } from '../../common/utils/prisma-error.util';
import { conversation_member_role } from '../../../generated/prisma/enums';
import { MessagesService } from './messages.service';
import { MessageListResponseDto, MessageResponseDto } from './messages.model';
import {
  CreatePollDto,
  POLL_CLOSE_MAX_MS,
  POLL_CLOSE_MIN_MS,
  PollDto,
  PollRow,
  PollSpec,
  PollVoteDto,
  maskOf,
  optionsOf,
  pollFallback,
  pollIsClosed,
  pollView,
} from './polls.model';

type Conversation = Awaited<
  ReturnType<ConversationsService['assertMembership']>
>;
type Tally = { counts: number[]; userIds: string[][] | null; total: number };

/**
 * P3d B23 (messages-telegram, G's server order 2026-12-05; PM rules 2026-12-05):
 * - one vote per user per poll: poll_votes @@unique([poll_id, user_id]); a second vote is 409 POLL_ALREADY_VOTED
 * - no vote after the poll closes (closed by its maker or an admin, or closes_at passed) or after the voter left the
 *   chat (every vote goes through assertMembership, which refuses a member who left). A vote and a close are
 *   serialised on the poll row (SELECT ... FOR UPDATE), so no vote slips in after a close.
 * - quiz answers (and counts) stay hidden until the user has voted; also shown to the quiz's maker and once closed
 * Sockets carry no results (they differ per viewer): poll:updated / poll:closed say "refresh" with the voter count.
 */
@Injectable()
export class PollsService {
  constructor(
    private readonly prismaService: PrismaService,
    private readonly conversationsService: ConversationsService,
    private readonly chatEventsService: ChatEventsService,
    private readonly messagesService: MessagesService,
  ) {}

  async create(
    userId: string,
    conversationHash: string,
    dto: CreatePollDto,
    now = new Date(),
  ): Promise<MessageResponseDto> {
    const options = dto.options;
    if (new Set(options.map((o) => o.toLowerCase())).size !== options.length)
      throw this.bad(
        'POLL_OPTIONS',
        'The options must all be different!||ជម្រើសទាំងអស់ត្រូវតែខុសគ្នា!',
      );
    const quiz = dto.quiz;
    if (quiz && (dto.allows_multiple || quiz.correct_option >= options.length))
      throw this.bad(
        'POLL_QUIZ',
        'A quiz has one right answer among its options!||កម្រងសំណួរមានចម្លើយត្រឹមត្រូវមួយក្នុងចំណោមជម្រើស!',
      );
    let closesAt: Date | null = null;
    if (dto.closes_at) {
      closesAt = new Date(dto.closes_at);
      const ahead = closesAt.getTime() - now.getTime();
      if (!(ahead >= POLL_CLOSE_MIN_MS && ahead <= POLL_CLOSE_MAX_MS))
        throw this.bad(
          'POLL_CLOSE_TIME',
          'A poll closes 30 seconds to one year ahead!||ការស្ទង់មតិបិទក្នុងរយៈពេល ៣០ វិនាទី ដល់មួយឆ្នាំ!',
        );
    }
    const spec: PollSpec = {
      question: dto.question,
      options,
      ...(quiz
        ? {
            correct_option: quiz.correct_option,
            ...(quiz.explanation ? { explanation: quiz.explanation } : {}),
          }
        : {}),
    };
    const sealed = encryptMessageContent(JSON.stringify(spec));
    const message = await this.messagesService.sendMessage(
      userId,
      conversationHash,
      {
        content: pollFallback(spec, !!quiz),
        topic_hash: dto.topic_hash,
        silent: dto.silent,
      },
      {
        poll: {
          payload: sealed.message_conent!,
          payload_key: sealed.message_key,
          option_count: options.length,
          is_anonymous: dto.is_anonymous !== false,
          allows_multiple: dto.allows_multiple === true,
          is_quiz: !!quiz,
          closes_at: closesAt,
        },
      },
    );
    // its maker sees the (empty) results and the quiz answer at once. A copy: the broadcast object (also kept for
    // the join replay) must never carry the maker's view
    const row = await this.findPoll(message.conversation_id, message.hash!);
    return Object.assign(
      Object.create(
        Object.getPrototypeOf(message) as object,
      ) as MessageResponseDto,
      message,
      { poll: await this.viewFor(userId, row) },
    );
  }

  async get(
    userId: string,
    conversationHash: string,
    messageHash: string,
  ): Promise<PollDto> {
    const conversation = await this.conversationsService.assertMembership(
      conversationHash,
      userId,
    );
    const row = await this.findPoll(conversation.id, messageHash);
    return (await this.viewFor(userId, row))!;
  }

  async vote(
    userId: string,
    conversationHash: string,
    messageHash: string,
    dto: PollVoteDto,
  ): Promise<PollDto> {
    chatRateLimiter.assert('send', userId);
    // PM: a member who left (or was removed) cannot vote
    const conversation = await this.conversationsService.assertMembership(
      conversationHash,
      userId,
    );
    this.conversationsService.assertNotPendingRequester(conversation, userId);
    // sec P3 #9: a vote is content: none into a direct chat with a block
    await this.messagesService.assertDirectNotBlocked(conversation, userId);
    const row = await this.findPoll(conversation.id, messageHash);
    const chosen = dto.options;
    if (
      new Set(chosen).size !== chosen.length ||
      chosen.some((i) => i >= row.poll.option_count) ||
      (!row.poll.allows_multiple && chosen.length !== 1)
    )
      throw this.bad(
        'POLL_OPTIONS',
        'Choose one of the poll options (several only when the poll allows it)!||សូមជ្រើសជម្រើសមួយ (ច្រើនបានតែពេលការស្ទង់មតិអនុញ្ញាត)!',
      );
    try {
      await this.prismaService.$transaction(async (tx) => {
        await this.lockOpen(tx, row.poll.id);
        await tx.poll_votes.create({
          data: {
            poll_id: row.poll.id,
            user_id: userId,
            options: maskOf(chosen),
          },
        });
      });
    } catch (e) {
      // PM: one vote per user per poll, by the unique key
      if (isUniqueConstraintViolation(e))
        throw new ConflictException({
          statusCode: 409,
          code: 'POLL_ALREADY_VOTED',
          message: 'You already voted!||អ្នកបានបោះឆ្នោតរួចហើយ!',
        });
      throw e;
    }
    return this.afterChange(userId, conversation, messageHash, 'poll:updated');
  }

  /** Take a vote back (a poll that is still open; never a quiz answer). */
  async retract(
    userId: string,
    conversationHash: string,
    messageHash: string,
  ): Promise<PollDto> {
    // sec P3 #7: each retract is broadcast to every member: the send budget
    chatRateLimiter.assert('send', userId);
    const conversation = await this.conversationsService.assertMembership(
      conversationHash,
      userId,
    );
    const row = await this.findPoll(conversation.id, messageHash);
    if (row.poll.is_quiz)
      throw this.bad(
        'POLL_QUIZ_FINAL',
        'A quiz answer is final!||ចម្លើយកម្រងសំណួរមិនអាចដកវិញបានទេ!',
      );
    const gone = await this.prismaService.$transaction(async (tx) => {
      await this.lockOpen(tx, row.poll.id);
      return tx.poll_votes.deleteMany({
        where: { poll_id: row.poll.id, user_id: userId },
      });
    });
    if (gone.count === 0)
      throw new NotFoundException({
        statusCode: 404,
        code: 'POLL_NOT_VOTED',
        message: 'You have not voted!||អ្នកមិនទាន់បានបោះឆ្នោតទេ!',
      });
    return this.afterChange(userId, conversation, messageHash, 'poll:updated');
  }

  /** Close it: its maker, or a group owner/admin. Closing twice is fine. */
  async close(
    userId: string,
    conversationHash: string,
    messageHash: string,
  ): Promise<PollDto> {
    chatRateLimiter.assert('send', userId);
    const conversation = await this.conversationsService.assertMembership(
      conversationHash,
      userId,
    );
    const row = await this.findPoll(conversation.id, messageHash);
    const role = conversation.members.find(
      (m) => m.user_id === userId && !m.left_at,
    )?.role;
    if (
      row.sender_id !== userId &&
      role !== conversation_member_role.owner &&
      role !== conversation_member_role.admin
    )
      throw new ForbiddenException({
        statusCode: 403,
        code: 'POLL_CLOSE_DENIED',
        message:
          'Only its maker or an admin can close a poll!||មានតែអ្នកបង្កើត ឬអ្នកគ្រប់គ្រងទេដែលអាចបិទការស្ទង់មតិ!',
      });
    const { count } = await this.prismaService.message_polls.updateMany({
      where: { id: row.poll.id, closed_at: null },
      data: { closed_at: new Date(), closed_by: userId },
    });
    // sec P3 #7: closing twice is fine, but only the close that closed it is announced
    if (count !== 1)
      return (await this.viewFor(
        userId,
        await this.findPoll(conversation.id, messageHash),
      ))!;
    return this.afterChange(userId, conversation, messageHash, 'poll:closed');
  }

  /** P3d: the list a viewer gets carries their own view of each poll in it (one query for votes, one for counts). */
  async withViews(
    userId: string,
    list: MessageListResponseDto,
  ): Promise<MessageListResponseDto> {
    const withPoll = list.data.filter((m) => m.poll);
    if (!withPoll.length) return list;
    const rows = await this.prismaService.message_polls.findMany({
      where: { message_id: { in: withPoll.map((m) => m.id) } },
      include: { _count: { select: { votes: true } } },
    });
    const tallies = await this.tally(userId, rows, withPoll);
    for (const m of withPoll) {
      const row = rows.find((r) => r.message_id === m.id);
      if (!row) continue;
      const t = tallies.get(row.id)!;
      m.poll = pollView(row, {
        userId,
        creatorId: m.sender_id,
        myMask: t.mine,
        counts: t.tally?.counts,
        userIds: t.tally?.userIds,
        total: row._count.votes,
      });
    }
    return list;
  }

  private async afterChange(
    userId: string,
    conversation: Conversation,
    messageHash: string,
    event: string,
  ): Promise<PollDto> {
    const row = await this.findPoll(conversation.id, messageHash);
    const view = (await this.viewFor(userId, row))!;
    this.chatEventsService.safeBroadcast(() =>
      this.chatEventsService.broadcastToConversation(
        conversation.hash,
        conversation.members.filter((m) => !m.left_at).map((m) => m.user_id),
        event,
        {
          conversation_hash: conversation.hash,
          message_hash: messageHash,
          total_voters: view.total_voters,
          is_closed: view.is_closed,
        },
      ),
    );
    return view;
  }

  /** Lock the poll row for this transaction and refuse a closed poll (PM: no vote after it closes). */
  private async lockOpen(
    tx: Parameters<Parameters<PrismaService['$transaction']>[0]>[0],
    pollId: number,
  ) {
    await tx.$queryRaw`SELECT id FROM message_polls WHERE id = ${pollId} FOR UPDATE`;
    const now = await tx.message_polls.findUnique({
      where: { id: pollId },
      select: { closed_at: true, closes_at: true },
    });
    if (!now || pollIsClosed(now))
      throw new ConflictException({
        statusCode: 409,
        code: 'POLL_CLOSED',
        message: 'This poll is closed!||ការស្ទង់មតិនេះបានបិទហើយ!',
      });
  }

  private async findPoll(conversationId: number, messageHash: string) {
    const message = await this.prismaService.messages.findUnique({
      where: { hash: messageHash },
      select: {
        id: true,
        sender_id: true,
        conversation_id: true,
        deleted_at: true,
        // sec P3 #9: a poll in a deleted topic is gone with the topic (the list hides it the same way)
        topic: { select: { status: true } },
        poll: { include: { _count: { select: { votes: true } } } },
      },
    });
    if (
      !message ||
      message.conversation_id !== conversationId ||
      message.deleted_at ||
      (message.topic && message.topic.status !== 1) ||
      !message.poll
    )
      throw new NotFoundException({
        statusCode: 404,
        code: 'POLL_NOT_FOUND',
        message: 'Poll not found!||រកមិនឃើញការស្ទង់មតិ!',
      });
    return { ...message, poll: message.poll };
  }

  private async viewFor(
    userId: string,
    row: {
      id: number;
      sender_id: string;
      poll: PollRow & { _count: { votes: number } };
    },
  ): Promise<PollDto | null> {
    const t = (
      await this.tally(
        userId,
        [row.poll],
        [{ id: row.id, sender_id: row.sender_id }],
      )
    ).get(row.poll.id)!;
    return pollView(row.poll, {
      userId,
      creatorId: row.sender_id,
      myMask: t.mine,
      counts: t.tally?.counts,
      userIds: t.tally?.userIds,
      total: row.poll._count.votes,
    });
  }

  /** This viewer's vote on each poll, and the counts of the polls whose results they may see. */
  private async tally(
    userId: string,
    rows: (PollRow & { _count: { votes: number } })[],
    messages: { id: number; sender_id: string }[],
  ): Promise<Map<number, { mine: number | null; tally: Tally | null }>> {
    const ids = rows.map((r) => r.id);
    const mine = await this.prismaService.poll_votes.findMany({
      where: { poll_id: { in: ids }, user_id: userId },
      select: { poll_id: true, options: true },
    });
    const myMask = new Map(mine.map((v) => [v.poll_id, v.options]));
    const sender = new Map(messages.map((m) => [m.id, m.sender_id]));
    const visible = rows.filter(
      (r) =>
        myMask.has(r.id) ||
        sender.get(r.message_id) === userId ||
        pollIsClosed(r),
    );
    const out = new Map<number, { mine: number | null; tally: Tally | null }>(
      rows.map((r) => [r.id, { mine: myMask.get(r.id) ?? null, tally: null }]),
    );
    if (!visible.length) return out;
    const named = new Set(
      visible.filter((r) => !r.is_anonymous).map((r) => r.id),
    );
    const counted = await this.prismaService.poll_votes.groupBy({
      by: ['poll_id', 'options'],
      where: { poll_id: { in: visible.map((r) => r.id) } },
      _count: { _all: true },
    });
    const voters = named.size
      ? await this.prismaService.poll_votes.findMany({
          where: { poll_id: { in: [...named] } },
          select: { poll_id: true, user_id: true, options: true },
          orderBy: { id: 'asc' },
        })
      : [];
    for (const r of visible) {
      const counts = Array.from({ length: r.option_count }, () => 0);
      let total = 0;
      for (const g of counted.filter((c) => c.poll_id === r.id)) {
        total += g._count._all;
        for (const i of optionsOf(g.options, r.option_count))
          counts[i] += g._count._all;
      }
      const userIds = named.has(r.id)
        ? counts.map((_, i) =>
            voters
              .filter((v) => v.poll_id === r.id && v.options & (1 << i))
              .map((v) => v.user_id),
          )
        : null;
      out.get(r.id)!.tally = { counts, userIds, total };
    }
    return out;
  }

  private bad(code: string, message: string) {
    return new BadRequestException({ statusCode: 400, code, message });
  }
}
