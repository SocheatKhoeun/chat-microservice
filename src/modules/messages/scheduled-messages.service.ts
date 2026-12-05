import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { PrismaService } from '../../core/services/prisma/prisma.service';
import { SettingService } from '../../core/services/setting/setting.service';
import { ChatEventsService } from '../../common/services/chat-events/chat-events.service';
import { chatRateLimiter } from '../../common/services/rate-limit/rate-limit';
import { generateHash } from '../../common/utils/generate-hash.util';
import { isUniqueConstraintViolation } from '../../common/utils/prisma-error.util';
import {
  decryptMessageContent,
  encryptMessageContent,
} from '../../common/utils/message-crypto.util';
import { message_type } from '../../../generated/prisma/enums';
import {
  MentionInputDto,
  MessageAttachmentDto,
  MessageResponseDto,
  SCHEDULED_PER_CONVERSATION_MAX,
  SCHEDULE_MAX_AHEAD_MS,
  SCHEDULE_MIN_AHEAD_MS,
  ScheduleMessageDto,
  ScheduledMessageDto,
  ScheduledMessageListDto,
  SendMessageDto,
} from './messages.model';
import { MessagesService, ResolvedAttachment } from './messages.service';

/**
 * P3c B21 (messages-telegram, G's server order 2026-12-05): scheduled send with a cancel.
 *
 * Queue: every send check runs when the message is scheduled (so the user hears "no" at once) and runs AGAIN when the
 * timer sends it (PM 2026-12-05): membership, a pending requester, a block, a closed topic, the reply and its quote,
 * the mentions and the attachments' single use, all through MessagesService.sendMessage. A queued message from a
 * member who has since left, been blocked or lost the topic fails (status failed, error_code) and is never posted.
 *
 * Privacy: the content, attachments and mentions wait encrypted in payload with the same envelope as messages; only
 * the sender lists, cancels or sends them early, and nothing about them reaches other members before they are sent.
 *
 * Once only: a row is claimed (pending -> sending) by one atomic update, so two chat processes never send it twice,
 * and its hash becomes the message hash, so a send that crashed half way is found again instead of repeated.
 *
 * CHAT_SCHEDULE_POLL_MS (1000-60000, default 5000; "off" = this process sends none, it still accepts and cancels).
 */
export function schedulePollMs(
  env: NodeJS.ProcessEnv = process.env,
): number | null {
  const raw = (env.CHAT_SCHEDULE_POLL_MS ?? '').trim().toLowerCase();
  if (raw === 'off' || raw === '0') return null;
  const n = Number(raw || 5000);
  return Number.isInteger(n) && n >= 1000 && n <= 60_000 ? n : 5000;
}

/** A row stuck in "sending" this long (the process died mid-send) is settled by the next tick. */
export const SCHEDULE_STALE_MS = 2 * 60 * 1000;
/** Rows sent per tick, oldest first. */
export const SCHEDULE_BATCH = 50;
/**
 * sec P3 #6: at most this many due messages per sender per pass (default pass 5 s: under 1 a second, below the
 * live send budget of 20 per 10 s). 100 messages queued for one minute go out over about 2 minutes, not as one
 * burst, and one sender's backlog never holds up anyone else's.
 */
export const SCHEDULE_PER_SENDER = 4;

type StoredAttachment = Omit<ResolvedAttachment, 'waveform'> & {
  waveform: string | null;
};
/** What waits encrypted: the send body without send_at; attachments as proven when queued. */
type ScheduledPayload = {
  content?: string;
  type?: message_type;
  replied_message_hash?: string;
  topic_hash?: string;
  quote?: { offset: number; length: number };
  mentions?: MentionInputDto[];
  attachments: StoredAttachment[];
  /** sec P3 #4: the sender's "no preview" choice waits with the message (absent in older rows = a preview) */
  link_preview?: boolean;
};

type Row = {
  id: number;
  hash: string;
  conversation_id: number;
  sender_id: string;
  payload: string;
  payload_key: string | null;
  is_silent: boolean;
  send_at: Date;
  status: string;
  error_code: string | null;
  claimed_at: Date | null;
  created_at: Date;
  conversation: { hash: string };
};

const withConversation = { conversation: { select: { hash: true } } };

/** The code a failed send leaves on the row (never the message text). */
export function failureCode(e: unknown): string {
  if (e instanceof HttpException) {
    const r = e.getResponse();
    const code =
      r &&
      typeof r === 'object' &&
      typeof (r as { code?: unknown }).code === 'string'
        ? (r as { code: string }).code
        : `HTTP_${e.getStatus()}`;
    return code.slice(0, 64);
  }
  return 'SEND_FAILED';
}

@Injectable()
export class ScheduledMessagesService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('ChatScheduled');
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly prismaService: PrismaService,
    private readonly settingService: SettingService,
    private readonly chatEventsService: ChatEventsService,
    private readonly messagesService: MessagesService,
  ) {}

  onModuleInit(): void {
    const ms = schedulePollMs();
    if (!ms) return;
    this.timer = setInterval(() => void this.tick(), ms);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  async schedule(
    userId: string,
    conversationHash: string,
    dto: ScheduleMessageDto,
    now = new Date(),
  ): Promise<ScheduledMessageDto> {
    chatRateLimiter.assert('send', userId);
    const sendAt = new Date(dto.send_at);
    const ahead = sendAt.getTime() - now.getTime();
    if (
      !Number.isFinite(ahead) ||
      ahead < SCHEDULE_MIN_AHEAD_MS ||
      ahead > SCHEDULE_MAX_AHEAD_MS
    )
      throw new BadRequestException({
        statusCode: 400,
        code: 'SCHEDULE_TIME',
        message:
          'Schedule it at least 10 seconds and at most one year ahead!||សូមកំណត់ពេលយ៉ាងតិច ១០ វិនាទី និងយ៉ាងច្រើនមួយឆ្នាំទៅមុខ!',
      });

    const prepared = await this.messagesService.prepareSend(
      userId,
      conversationHash,
      dto,
    );
    // P4e F5: no scheduling around slow mode
    this.messagesService.assertMaySchedule(prepared.conversation, userId);
    const payload: ScheduledPayload = {
      content: dto.content,
      type: dto.type,
      replied_message_hash: dto.replied_message_hash,
      topic_hash: dto.topic_hash,
      ...(dto.link_preview === false ? { link_preview: false } : {}),
      quote: dto.quote
        ? { offset: dto.quote.offset, length: dto.quote.length }
        : undefined,
      mentions: dto.mentions?.map((m) => ({
        user_id: m.user_id,
        offset: m.offset,
        length: m.length,
      })),
      attachments: prepared.attachments.map((a) => ({
        ...a,
        waveform: a.waveform
          ? Buffer.from(a.waveform).toString('base64')
          : null,
      })),
    };
    const sealed = encryptMessageContent(JSON.stringify(payload));
    // the 100 cap is per sender per conversation: count and insert under the sender's own membership row lock,
    // so parallel requests queue behind each other instead of all seeing 99 (sec P3 low; no other member waits)
    const row = await this.prismaService.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM conversation_members WHERE conversation_id = ${prepared.conversation.id} AND user_id = ${userId} FOR UPDATE`;
      const queued = await tx.scheduled_messages.count({
        where: {
          sender_id: userId,
          conversation_id: prepared.conversation.id,
        },
      });
      if (queued >= SCHEDULED_PER_CONVERSATION_MAX)
        throw new BadRequestException({
          statusCode: 400,
          code: 'SCHEDULE_LIMIT',
          message:
            'At most 100 scheduled messages per conversation!||យ៉ាងច្រើន ១០០ សារកំណត់ពេលក្នុងមួយការសន្ទនា!',
        });
      return tx.scheduled_messages.create({
        data: {
          hash: generateHash(),
          conversation_id: prepared.conversation.id,
          sender_id: userId,
          payload: sealed.message_conent!,
          payload_key: sealed.message_key,
          is_silent: dto.silent === true,
          send_at: sendAt,
        },
        include: withConversation,
      });
    });
    const out = this.toDto(
      row,
      await this.settingService.getFileBaseUrl(userId),
    );
    // the sender's other devices list it too; no one else hears of it
    this.tellSender(userId, 'scheduled:created', out);
    return out;
  }

  async list(
    userId: string,
    conversationHash: string,
  ): Promise<ScheduledMessageListDto> {
    const rows = await this.prismaService.scheduled_messages.findMany({
      where: { sender_id: userId, conversation: { hash: conversationHash } },
      orderBy: [{ send_at: 'asc' }, { id: 'asc' }],
      take: SCHEDULED_PER_CONVERSATION_MAX,
      include: withConversation,
    });
    const baseUrl = await this.settingService.getFileBaseUrl(userId);
    return { data: rows.map((r) => this.toDto(r, baseUrl)) };
  }

  /** Cancel (or clear a failed one). A message the timer is sending right now cannot be cancelled: 409. */
  async cancel(
    userId: string,
    conversationHash: string,
    scheduledHash: string,
  ): Promise<void> {
    const where = {
      hash: scheduledHash,
      sender_id: userId,
      conversation: { hash: conversationHash },
    };
    const gone = await this.prismaService.scheduled_messages.deleteMany({
      where: { ...where, status: { in: ['pending', 'failed'] } },
    });
    if (gone.count === 0) {
      const busy = await this.prismaService.scheduled_messages.findFirst({
        where,
        select: { id: true },
      });
      if (busy)
        throw new ConflictException({
          statusCode: 409,
          code: 'SCHEDULE_SENDING',
          message:
            'This message is being sent now!||សារនេះកំពុងត្រូវបានផ្ញើឥឡូវនេះ!',
        });
      throw this.notFound();
    }
    this.tellSender(userId, 'scheduled:canceled', {
      conversation_hash: conversationHash,
      hash: scheduledHash,
    });
  }

  /** Send a queued (or failed) message now, through every send check; its error comes back as is. */
  async sendNow(
    userId: string,
    conversationHash: string,
    scheduledHash: string,
  ): Promise<MessageResponseDto> {
    const row = await this.prismaService.scheduled_messages.findFirst({
      where: {
        hash: scheduledHash,
        sender_id: userId,
        conversation: { hash: conversationHash },
      },
      include: withConversation,
    });
    if (!row) throw this.notFound();
    chatRateLimiter.assert('send', userId);
    const sent = await this.dispatch(row, { rethrow: true, from: row.status });
    if (!sent)
      throw new ConflictException({
        statusCode: 409,
        code: 'SCHEDULE_SENDING',
        message:
          'This message is being sent now!||សារនេះកំពុងត្រូវបានផ្ញើឥឡូវនេះ!',
      });
    return sent;
  }

  /** One timer pass: settle stuck rows, then send what is due, oldest first. Never overlaps itself. */
  async tick(now = new Date()): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    let sent = 0;
    try {
      await this.settleStale(now);
      for (const row of await this.dueFairly(now))
        if (await this.dispatch(row)) sent++;
    } catch (e) {
      this.logger.warn(
        `scheduled tick failed: ${e instanceof Error ? e.name : 'error'}`,
      );
    } finally {
      this.running = false;
    }
    return sent;
  }

  /** sec P3 #6: the senders who waited longest first, then each one's oldest few (SCHEDULE_PER_SENDER). */
  private async dueFairly(now: Date): Promise<Row[]> {
    const where = { status: 'pending' as const, send_at: { lte: now } };
    const senders = await this.prismaService.scheduled_messages.groupBy({
      by: ['sender_id'],
      where,
      orderBy: { _min: { send_at: 'asc' } },
      take: Math.ceil(SCHEDULE_BATCH / SCHEDULE_PER_SENDER),
    });
    const out: Row[] = [];
    for (const { sender_id } of senders)
      out.push(
        ...(await this.prismaService.scheduled_messages.findMany({
          where: { ...where, sender_id },
          orderBy: [{ send_at: 'asc' }, { id: 'asc' }],
          take: SCHEDULE_PER_SENDER,
          include: withConversation,
        })),
      );
    return out;
  }

  /**
   * Claim the row (one process only), send it as its sender through every send check, then delete it. A refused
   * send leaves it failed with a code and tells the sender. Returns the message, or null when not sent.
   */
  private async dispatch(
    row: Row,
    opts: { rethrow?: boolean; from?: string } = {},
  ): Promise<MessageResponseDto | null> {
    const from = opts.from === 'failed' ? 'failed' : 'pending';
    const claim = await this.prismaService.scheduled_messages.updateMany({
      where: { id: row.id, status: from },
      data: { status: 'sending', claimed_at: new Date(), error_code: null },
    });
    if (claim.count !== 1) return null;
    try {
      const p = this.open(row);
      const dto: SendMessageDto = {
        content: p.content,
        type: p.type,
        replied_message_hash: p.replied_message_hash,
        topic_hash: p.topic_hash,
        quote: p.quote,
        mentions: p.mentions,
        silent: row.is_silent,
        link_preview: p.link_preview !== false,
      };
      const message = await this.messagesService.sendMessage(
        row.sender_id,
        row.conversation.hash,
        dto,
        {
          hash: row.hash,
          scheduled: true,
          resolved: p.attachments.map((a) => ({
            ...a,
            waveform: a.waveform
              ? new Uint8Array(Buffer.from(a.waveform, 'base64'))
              : null,
          })),
        },
      );
      await this.settleSent(row, message.hash);
      return message;
    } catch (e) {
      // the message is already there (a crashed send that did post): settle, never post twice
      if (
        isUniqueConstraintViolation(e) &&
        (await this.prismaService.messages.findUnique({
          where: { hash: row.hash },
          select: { id: true },
        }))
      ) {
        await this.settleSent(row, row.hash);
        return null;
      }
      const code = failureCode(e);
      await this.prismaService.scheduled_messages.updateMany({
        where: { id: row.id, status: 'sending' },
        data: { status: 'failed', error_code: code },
      });
      this.logger.warn(`scheduled message not sent: ${code}`);
      this.tellSender(row.sender_id, 'scheduled:failed', {
        conversation_hash: row.conversation.hash,
        hash: row.hash,
        error_code: code,
      });
      if (opts.rethrow) throw e;
      return null;
    }
  }

  private async settleSent(row: Row, messageHash: string | null) {
    await this.prismaService.scheduled_messages.deleteMany({
      where: { id: row.id },
    });
    this.tellSender(row.sender_id, 'scheduled:sent', {
      conversation_hash: row.conversation.hash,
      hash: row.hash,
      message_hash: messageHash,
    });
  }

  /** A row left "sending" by a process that died: sent if its message exists, otherwise failed (INTERRUPTED). */
  private async settleStale(now: Date) {
    const stale = await this.prismaService.scheduled_messages.findMany({
      where: {
        status: 'sending',
        claimed_at: { lt: new Date(now.getTime() - SCHEDULE_STALE_MS) },
      },
      take: SCHEDULE_BATCH,
      include: withConversation,
    });
    for (const row of stale) {
      const posted = await this.prismaService.messages.findUnique({
        where: { hash: row.hash },
        select: { id: true },
      });
      if (posted) {
        await this.settleSent(row, row.hash);
        continue;
      }
      const moved = await this.prismaService.scheduled_messages.updateMany({
        where: { id: row.id, status: 'sending' },
        data: { status: 'failed', error_code: 'INTERRUPTED' },
      });
      if (moved.count)
        this.tellSender(row.sender_id, 'scheduled:failed', {
          conversation_hash: row.conversation.hash,
          hash: row.hash,
          error_code: 'INTERRUPTED',
        });
    }
  }

  private open(row: Row): ScheduledPayload {
    const text = decryptMessageContent({
      message_conent: row.payload,
      message_key: row.payload_key,
    });
    if (!text) throw new Error('scheduled payload unreadable');
    return JSON.parse(text) as ScheduledPayload;
  }

  private toDto(row: Row, baseUrl: string): ScheduledMessageDto {
    let p: ScheduledPayload | null = null;
    try {
      p = this.open(row);
    } catch {
      p = null; // a key no longer on the keyring: still listed, so it can be cancelled
    }
    return {
      hash: row.hash,
      conversation_hash: row.conversation.hash,
      send_at: row.send_at,
      status: row.status,
      error_code: row.error_code,
      is_silent: row.is_silent,
      type: p?.type ?? message_type.text,
      content: p?.content ?? null,
      replied_message_hash: p?.replied_message_hash ?? null,
      topic_hash: p?.topic_hash ?? null,
      quote: p?.quote ?? null,
      mentions: p?.mentions ?? [],
      attachments: (p?.attachments ?? []).map(
        (a) =>
          new MessageAttachmentDto(
            {
              ...a,
              id: 0,
              waveform: a.waveform
                ? new Uint8Array(Buffer.from(a.waveform, 'base64'))
                : null,
            },
            baseUrl,
          ),
      ),
      created_at: row.created_at,
    };
  }

  private tellSender(userId: string, event: string, payload: unknown) {
    this.chatEventsService.safeBroadcast(() =>
      this.chatEventsService.notifyUsers([userId], event, payload),
    );
  }

  private notFound() {
    return new NotFoundException({
      statusCode: 404,
      code: 'SCHEDULE_NOT_FOUND',
      message: 'Scheduled message not found!||រកមិនឃើញសារកំណត់ពេល!',
    });
  }
}
