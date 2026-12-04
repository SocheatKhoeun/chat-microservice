import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { Prisma } from '../../../generated/prisma/client';
import { conversation_type } from '../../../generated/prisma/enums';
import { PrismaService } from '../../core/services/prisma/prisma.service';
import { ChatEventsService } from '../../common/services/chat-events/chat-events.service';
import {
  disappearingEnabled,
  isDisappearSeconds,
} from '../../common/utils/disappearing';
import { AttachmentsService } from '../attachments/attachments.service';
import { isRetryableTxError } from '../../common/utils/prisma-error.util';

/** Messages erased per batch, oldest expiry first. */
export const SWEEP_BATCH = 200;
/** One tick keeps taking full batches for at most this long. */
export const SWEEP_BUDGET_MS = 2000;
/**
 * The lease: the erase transaction moves expires_at this far ahead, so no other instance takes the batch again while
 * its files are removed (the live run with two instances deadlocked without it). Done = expires_at cleared; a crash or
 * a storage error leaves the lease, so the batch is tried again after it. The text is gone either way.
 */
export const FILE_RETRY_MS = 10 * 60 * 1000;
/**
 * READ COMMITTED: no gap or next-key locks, so a range probe on the expires_at index never blocks another instance's
 * writes to it (under REPEATABLE READ two instances deadlocked live). SKIP LOCKED still keeps their batches apart.
 */
const RC = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted };

/** Direct chats cleared per round of an org-off call. */
export const ORG_OFF_ROUND = 500;

/** CHAT_DISAPPEAR_SWEEP_MS: the expiry job's tick (default 30 s; off/0 = no job on this instance). */
export function sweepPollMs(
  env: NodeJS.ProcessEnv = process.env,
): number | null {
  const raw = (env.CHAT_DISAPPEAR_SWEEP_MS ?? '').trim().toLowerCase();
  if (raw === 'off' || raw === '0') return null;
  const n = Number(raw || 30_000);
  return Number.isInteger(n) && n >= 1000 && n <= 600_000 ? n : 30_000;
}

export type TimerView = {
  conversation_hash: string;
  disappear_after_s: number | null;
  disappear_set_by: string | null;
  disappear_set_at: Date | null;
};

export type SweepResult = {
  picked: number;
  erased: number;
  files_removed: number;
  files_failed: number;
};

const notFound = () =>
  new NotFoundException('Conversation not found!||រកមិនឃើញការសន្ទនា!');

/**
 * T4 disappearing messages: the trusted client's timer and org-off routes, and the expiry job.
 *
 * The job (every instance runs it): SELECT ... FOR UPDATE SKIP LOCKED takes up to 200 due messages no other instance
 * holds, erases their content and puts a 10-minute lease on them in that transaction, then removes their files and
 * finally clears expires_at. A crash in between leaves the lease, so a tick after it redoes the batch: every step is
 * idempotent. No conversation or member row is locked, so sends never wait on it.
 */
@Injectable()
export class DisappearingService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('ChatDisappearing');
  private timer?: NodeJS.Timeout;
  private first?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly chatEvents: ChatEventsService,
    @Optional() private readonly attachments?: AttachmentsService,
  ) {}

  onModuleInit(): void {
    const ms = sweepPollMs();
    if (!ms) return;
    // jitter: several instances started together do not tick together
    this.first = setTimeout(
      () => {
        void this.tick();
        this.timer = setInterval(() => void this.tick(), ms);
        this.timer.unref();
      },
      Math.floor(Math.random() * ms),
    );
    this.first.unref();
  }

  onModuleDestroy(): void {
    if (this.first) clearTimeout(this.first);
    if (this.timer) clearInterval(this.timer);
    this.first = this.timer = undefined;
  }

  /** PUT v1/server/conversations/:hash/disappearing: OMS checked the org switches; chat checks the chat. */
  async setTimer(
    clientId: number,
    conversationHash: string,
    actorId: string,
    seconds: number | null,
    now: Date = new Date(),
  ): Promise<TimerView> {
    if (!disappearingEnabled()) throw new NotFoundException();
    const actor = await this.prisma.users.findUnique({
      where: { id: actorId },
      select: { oauth_client_id: true },
    });
    if (!actor || actor.oauth_client_id !== clientId)
      throw new NotFoundException('User not found!||រកមិនឃើញអ្នកប្រើប្រាស់!');
    const conversation = await this.prisma.conversations.findUnique({
      where: { hash: conversationHash },
      include: { members: { select: { user_id: true, left_at: true } } },
    });
    if (!conversation) throw notFound();
    if (!conversation.members.some((m) => m.user_id === actorId && !m.left_at))
      throw new ForbiddenException(
        'You are not a member of this conversation!||អ្នកមិនមែនជាសមាជិកនៃការសន្ទនានេះទេ!',
      );
    if (conversation.type !== conversation_type.direct)
      throw new BadRequestException({
        statusCode: 400,
        code: 'DISAPPEARING_DIRECT_ONLY',
        message:
          'Disappearing messages are for direct chats only!||សារបាត់ដោយស្វ័យប្រវត្តិ មានតែក្នុងការជជែកផ្ទាល់ប៉ុណ្ណោះ!',
      });
    if (seconds !== null && !isDisappearSeconds(seconds))
      throw new BadRequestException({
        statusCode: 400,
        code: 'DISAPPEARING_VALUE',
        message:
          'Choose 1 day, 1 week or 1 month!||សូមជ្រើសរើស ១ ថ្ងៃ ១ សប្តាហ៍ ឬ ១ ខែ!',
      });
    const updated = await this.prisma.conversations.update({
      where: { id: conversation.id },
      data: {
        disappear_after_s: seconds,
        disappear_set_by: actorId,
        disappear_set_at: now,
      },
      select: {
        hash: true,
        disappear_after_s: true,
        disappear_set_by: true,
        disappear_set_at: true,
      },
    });
    const view: TimerView = {
      conversation_hash: updated.hash,
      disappear_after_s: updated.disappear_after_s,
      disappear_set_by: updated.disappear_set_by,
      disappear_set_at: updated.disappear_set_at,
    };
    const memberIds = conversation.members
      .filter((m) => !m.left_at)
      .map((m) => m.user_id);
    this.chatEvents.safeBroadcast(() =>
      this.chatEvents.broadcastToConversation(
        updated.hash,
        memberIds,
        'conversation:disappearing_changed',
        view,
      ),
    );
    return view;
  }

  /**
   * POST v1/server/disappearing/off: an org turned its switch off; every direct chat with one of these users (of this
   * client) loses its timer. Messages already stamped still expire. Idempotent: a chat already off is not touched, so
   * the api may resend a batch after a crash.
   */
  async orgOff(
    clientId: number,
    userIds: string[],
    now: Date = new Date(),
  ): Promise<{ cleared: number }> {
    if (!disappearingEnabled()) throw new NotFoundException();
    const own = await this.prisma.users.findMany({
      where: { id: { in: [...new Set(userIds)] }, oauth_client_id: clientId },
      select: { id: true },
    });
    const ids = own.map((u) => u.id);
    let cleared = 0;
    // each round clears what it found, so the next round finds the rest; bounded however many chats there are
    for (let round = 0; ids.length && round < 1000; round++) {
      const chats = await this.prisma.conversations.findMany({
        where: {
          type: conversation_type.direct,
          disappear_after_s: { not: null },
          members: { some: { user_id: { in: ids } } },
        },
        select: {
          id: true,
          hash: true,
          members: { select: { user_id: true, left_at: true } },
        },
        take: ORG_OFF_ROUND,
      });
      if (!chats.length) break;
      const r = await this.prisma.conversations.updateMany({
        where: {
          id: { in: chats.map((c) => c.id) },
          disappear_after_s: { not: null },
        },
        data: {
          disappear_after_s: null,
          disappear_set_by: null,
          disappear_set_at: now,
        },
      });
      cleared += r.count;
      for (const c of chats)
        this.chatEvents.safeBroadcast(() =>
          this.chatEvents.broadcastToConversation(
            c.hash,
            c.members.filter((m) => !m.left_at).map((m) => m.user_id),
            'conversation:disappearing_changed',
            {
              conversation_hash: c.hash,
              disappear_after_s: null,
              disappear_set_by: null,
              disappear_set_at: now,
            } satisfies TimerView,
          ),
        );
      if (chats.length < ORG_OFF_ROUND) break;
    }
    return { cleared };
  }

  /** One timer pass: full batches until none is left or the budget is spent. One pass at a time per instance. */
  async tick(): Promise<SweepResult | null> {
    if (this.running) return null;
    this.running = true;
    const total: SweepResult = {
      picked: 0,
      erased: 0,
      files_removed: 0,
      files_failed: 0,
    };
    try {
      const start = Date.now();
      for (;;) {
        const r = await this.sweepOnce(new Date()).catch((e: unknown) => {
          // a deadlock rolled the batch back whole; the next try takes it again
          if (isRetryableTxError(e)) return this.sweepOnce(new Date());
          throw e;
        });
        total.picked += r.picked;
        total.erased += r.erased;
        total.files_removed += r.files_removed;
        total.files_failed += r.files_failed;
        if (r.picked < SWEEP_BATCH || Date.now() - start > SWEEP_BUDGET_MS)
          break;
      }
      if (total.picked)
        // counts only: never a message id, hash, text or file path
        this.logger.log(
          JSON.stringify({ event: 'chat.disappear.sweep', ...total }),
        );
      return total;
    } catch (e) {
      this.logger.warn(
        JSON.stringify({
          event: 'chat.disappear.sweep_failed',
          error: e instanceof Error ? e.name : 'unknown',
        }),
      );
      return null;
    } finally {
      this.running = false;
    }
  }

  /** One batch of due messages: erase in one transaction, then the files, then mark them done. */
  async sweepOnce(now: Date): Promise<SweepResult> {
    const picked = await this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ id: number | bigint }[]>`
        SELECT id FROM messages
        WHERE expires_at IS NOT NULL AND expires_at <= ${now}
        ORDER BY expires_at
        LIMIT ${Prisma.raw(String(SWEEP_BATCH))}
        FOR UPDATE SKIP LOCKED`;
      if (!rows.length) return [];
      const ids = rows.map((r) => Number(r.id));
      const found = await tx.messages.findMany({
        where: { id: { in: ids } },
        select: {
          id: true,
          hash: true,
          erased_at: true,
          conversation: {
            select: {
              hash: true,
              members: { select: { user_id: true, left_at: true } },
            },
          },
          attachments: { select: { file_url: true, thumb_url: true } },
        },
      });
      // the text and its wrapped per-message key go; the row stays as who/when metadata
      await tx.messages.updateMany({
        where: { id: { in: ids } },
        data: {
          message_conent: null,
          message_key: null,
          is_pinned: false,
          pinned_at: null,
          pinned_by: null,
          contact_user_id: null,
          // T3: the sticker reference goes (the stickers row and its file stay: other messages may use them)
          sticker_id: null,
          expires_at: new Date(now.getTime() + FILE_RETRY_MS),
        },
      });
      await tx.messages.updateMany({
        where: { id: { in: ids }, deleted_at: null },
        data: { deleted_at: now },
      });
      await tx.messages.updateMany({
        where: { id: { in: ids }, erased_at: null },
        data: { erased_at: now },
      });
      const byMessage = { message_id: { in: ids } };
      await tx.message_link_previews.deleteMany({ where: byMessage });
      await tx.message_polls.deleteMany({ where: byMessage }); // its votes cascade
      await tx.message_reactions.deleteMany({ where: byMessage });
      await tx.message_mentions.deleteMany({ where: byMessage });
      await tx.message_saves.deleteMany({ where: byMessage });
      // type, size, duration and dimensions stay; the name and the voice waveform go
      await tx.message_attachments.updateMany({
        where: byMessage,
        data: { file_name: null, waveform: null },
      });
      return found;
    }, RC);
    const result: SweepResult = {
      picked: picked.length,
      erased: picked.filter((m) => !m.erased_at).length,
      files_removed: 0,
      files_failed: 0,
    };
    if (!picked.length) return result;

    // members drop it now (the content is already gone)
    const byChat = new Map<string, (typeof picked)[number][]>();
    for (const m of picked) {
      const list = byChat.get(m.conversation.hash) ?? [];
      list.push(m);
      byChat.set(m.conversation.hash, list);
    }
    for (const [hash, list] of byChat)
      this.chatEvents.safeBroadcast(() =>
        this.chatEvents.broadcastToConversation(
          hash,
          list[0].conversation.members
            .filter((x) => !x.left_at)
            .map((x) => x.user_id),
          'message:expired',
          {
            conversation_hash: hash,
            message_hashes: list.map((m) => m.hash).filter(Boolean),
          },
        ),
      );

    // files: a forward shares its source's object, so an object still used by a live message stays
    const pathsOf = (m: (typeof picked)[number]) =>
      m.attachments
        .flatMap((a) => [a.file_url, a.thumb_url])
        .filter((p): p is string => !!p);
    const paths = [...new Set(picked.flatMap(pathsOf))];
    const stillUsed = new Set<string>();
    if (paths.length) {
      const live = await this.prisma.message_attachments.findMany({
        where: {
          OR: [{ file_url: { in: paths } }, { thumb_url: { in: paths } }],
          message: { erased_at: null },
        },
        select: { file_url: true, thumb_url: true },
      });
      for (const a of live) {
        stillUsed.add(a.file_url);
        if (a.thumb_url) stillUsed.add(a.thumb_url);
      }
    }
    const toRemove = paths.filter((p) => !stillUsed.has(p));
    const failed = new Set<string>();
    if (toRemove.length) {
      const r = this.attachments
        ? await this.attachments.removeStored(toRemove)
        : { removed: [], failed: toRemove };
      result.files_removed = r.removed.length;
      result.files_failed = r.failed.length;
      for (const p of r.failed) failed.add(p);
    }
    const done = picked
      .filter((m) => !pathsOf(m).some((p) => failed.has(p)))
      .map((m) => m.id);
    // the rest keep their lease and come back after it
    await this.prisma.$transaction(
      [
        this.prisma.message_attachments.updateMany({
          where: { message_id: { in: done } },
          data: { file_url: '', thumb_url: null },
        }),
        this.prisma.messages.updateMany({
          where: { id: { in: done } },
          data: { expires_at: null },
        }),
      ],
      RC,
    );
    return result;
  }
}
