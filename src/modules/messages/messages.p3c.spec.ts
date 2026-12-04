/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call, @typescript-eslint/require-await */
import { ForbiddenException, HttpException } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { MessagesService } from './messages.service';
import {
  ScheduleMessageDto,
  SendMessageDto,
  SCHEDULED_PER_CONVERSATION_MAX,
} from './messages.model';
import { WsSendMessageDto } from '../chat/chat.model';
import {
  ScheduledMessagesService,
  SCHEDULE_PER_SENDER,
  SCHEDULE_STALE_MS,
  failureCode,
  schedulePollMs,
} from './scheduled-messages.service';
import { validateDto } from '../../common/utils/validate-dto.util';
import { setMessageKeyringForTest } from '../../common/utils/message-keyring';
import { chatRateLimiter } from '../../common/services/rate-limit/rate-limit';

// P3c (messages-telegram, G's server order 2026-12-05): B21 scheduled send with a cancel (every send check runs when
// queued AND again when the timer sends it: PM 2026-12-05), B22 silent send (no push, flagged for the devices).

const NOW = new Date('2026-12-05T10:00:00.000Z');
const later = (ms: number) => new Date(NOW.getTime() + ms).toISOString();
beforeAll(() =>
  setMessageKeyringForTest({
    activeId: 'k1',
    keys: new Map([['k1', randomBytes(32)]]),
  }),
);
afterAll(() => setMessageKeyringForTest(undefined));
beforeEach(() =>
  jest.spyOn(chatRateLimiter, 'assert').mockImplementation(() => undefined),
);
afterEach(() => jest.restoreAllMocks());

type Row = Record<string, any>;

/** An in-memory scheduled_messages table, just what the service asks of it. */
function table() {
  const rows: Row[] = [];
  let id = 0;
  const match = (r: Row, w: any = {}) =>
    (w.id === undefined || r.id === w.id) &&
    (w.hash === undefined || r.hash === w.hash) &&
    (w.sender_id === undefined || r.sender_id === w.sender_id) &&
    (w.conversation_id === undefined ||
      r.conversation_id === w.conversation_id) &&
    (w.conversation?.hash === undefined ||
      r.conversation.hash === w.conversation.hash) &&
    (w.status === undefined ||
      (typeof w.status === 'string'
        ? r.status === w.status
        : w.status.in.includes(r.status))) &&
    (w.send_at?.lte === undefined || r.send_at <= w.send_at.lte) &&
    (w.claimed_at?.lt === undefined ||
      (r.claimed_at && r.claimed_at < w.claimed_at.lt));
  const api = {
    rows,
    create: jest.fn(async ({ data }: any) => {
      const r = {
        id: ++id,
        status: 'pending',
        error_code: null,
        claimed_at: null,
        created_at: NOW,
        conversation: { hash: 'c' },
        ...data,
      };
      rows.push(r);
      return r;
    }),
    count: jest.fn(
      async ({ where }: any) => rows.filter((r) => match(r, where)).length,
    ),
    findMany: jest.fn(async ({ where, take }: any) =>
      rows
        .filter((r) => match(r, where))
        .sort((a, b) => +a.send_at - +b.send_at || a.id - b.id)
        .slice(0, take ?? Infinity),
    ),
    // sec P3 #6: senders with due rows, the longest-waiting first
    groupBy: jest.fn(async ({ where, take }: any) => {
      const first = new Map<string, number>();
      for (const r of rows.filter((x) => match(x, where)))
        first.set(
          r.sender_id,
          Math.min(first.get(r.sender_id) ?? Infinity, +r.send_at),
        );
      return [...first]
        .sort((a, b) => a[1] - b[1])
        .slice(0, take ?? Infinity)
        .map(([sender_id]) => ({ sender_id }));
    }),
    findFirst: jest.fn(
      async ({ where }: any) => rows.find((r) => match(r, where)) ?? null,
    ),
    updateMany: jest.fn(async ({ where, data }: any) => {
      const hit = rows.filter((r) => match(r, where));
      hit.forEach((r) => Object.assign(r, data));
      return { count: hit.length };
    }),
    deleteMany: jest.fn(async ({ where }: any) => {
      const hit = rows.filter((r) => match(r, where));
      hit.forEach((r) => rows.splice(rows.indexOf(r), 1));
      return { count: hit.length };
    }),
  };
  return api;
}

function make(over: { member?: boolean } = {}) {
  const sched = table();
  const posted = new Set<string>();
  const create = jest.fn(async ({ data }: any) => {
    posted.add(data.hash);
    return {
      id: 9,
      hash: data.hash,
      conversation_id: 7,
      sender_id: data.sender_id,
      type: data.type,
      message_conent: data.message_conent ?? null,
      message_key: data.message_key ?? null,
      replied_message_id: null,
      replied_message: null,
      original_sender_id: null,
      topic_id: null,
      is_silent: data.is_silent ?? false,
      deleted_at: null,
      edited_at: null,
      is_pinned: false,
      created_at: NOW,
      updated_at: NOW,
      attachments: (data.attachments?.create ?? []).map(
        (a: Row, i: number) => ({ id: i + 1, ...a }),
      ),
      reactions: [],
      reads: [],
      deliveries: [],
      mentions: [],
    };
  });
  const prisma: any = {
    $queryRaw: jest.fn(async () => [{ id: 1 }]),
    scheduled_messages: sched,
    messages: {
      create,
      findUnique: jest.fn(async ({ where }: any) =>
        posted.has(where.hash) ? { id: 1 } : null,
      ),
    },
    message_attachments: { findFirst: jest.fn(async () => null) },
  };
  prisma.$transaction = jest.fn(async (fn: any) => fn(prisma));
  const conversations = {
    assertNotPendingRequester: jest.fn(),
    assertMembership: jest.fn(async () => {
      if (over.member === false) throw new ForbiddenException('not a member');
      return {
        id: 7,
        hash: 'c',
        name: 'Team',
        type: 'group',
        members: [
          { user_id: 'me', left_at: null, role: 'member' },
          {
            user_id: 'sok',
            left_at: null,
            role: 'member',
            is_mentions_muted: true,
          },
        ],
      };
    }),
  };
  const events = {
    notifyUsers: jest.fn(),
    broadcastToConversation: jest.fn(),
    safeBroadcast: (fn: () => void) => fn(),
  };
  const push = { send: jest.fn(async () => 'sent') };
  const setting = {
    getFileBaseUrl: jest.fn().mockResolvedValue('http://s3'),
    getSecret: jest.fn().mockResolvedValue('x'.repeat(40)),
  };
  const msgs = new MessagesService(
    prisma as never,
    setting as never,
    conversations as never,
    events as never,
    { assertNotBlocked: jest.fn() } as never,
    push as never,
  );
  const svc = new ScheduledMessagesService(
    prisma as never,
    setting as never,
    events as never,
    msgs,
  );
  return {
    svc,
    msgs,
    sched,
    create,
    events,
    push,
    conversations,
    posted,
    prisma,
  };
}
const code = async (p: Promise<unknown>) => {
  const e = (await p.catch((x: unknown) => x)) as HttpException;
  expect(e).toBeInstanceOf(HttpException);
  return [e.getStatus(), (e.getResponse() as { code?: string }).code];
};
const TEXT = 'Board meeting moved to 9';
const queue = (
  t: ReturnType<typeof make>,
  extra: Partial<ScheduleMessageDto> = {},
) =>
  t.svc.schedule(
    'me',
    'c',
    { content: TEXT, send_at: later(60_000), ...extra },
    NOW,
  );
const sentTo = (t: ReturnType<typeof make>, event: string) =>
  t.events.notifyUsers.mock.calls.filter((c: any[]) => c[1] === event);

describe('settings and codes', () => {
  it('poll interval 1-60 s, default 5 s, off disables', () => {
    expect(schedulePollMs({})).toBe(5000);
    expect(schedulePollMs({ CHAT_SCHEDULE_POLL_MS: '2000' })).toBe(2000);
    expect(schedulePollMs({ CHAT_SCHEDULE_POLL_MS: '50' })).toBe(5000);
    expect(schedulePollMs({ CHAT_SCHEDULE_POLL_MS: 'off' })).toBeNull();
  });
  it('the failure code is the refusal code or HTTP status, never text', () => {
    expect(failureCode(new ForbiddenException('x'))).toBe('HTTP_403');
    expect(
      failureCode(new ForbiddenException({ code: 'BLOCKED', message: 'm' })),
    ).toBe('BLOCKED');
    expect(failureCode(new Error(TEXT))).toBe('SEND_FAILED');
  });
});

describe('B21 schedule', () => {
  it('queues it encrypted (no plain text stored), only the sender hears of it, nothing is posted yet', async () => {
    const t = make();
    const r = await queue(t, { silent: true });
    expect(t.sched.rows).toHaveLength(1);
    expect(JSON.stringify(t.sched.rows[0])).not.toContain('Board');
    expect(t.sched.rows[0].is_silent).toBe(true);
    expect(r).toMatchObject({
      content: TEXT,
      status: 'pending',
      is_silent: true,
      conversation_hash: 'c',
    });
    expect(t.create).not.toHaveBeenCalled();
    expect(t.events.broadcastToConversation).not.toHaveBeenCalled();
    expect(t.events.notifyUsers).toHaveBeenCalledWith(
      ['me'],
      'scheduled:created',
      r,
    );
  });

  it('send_at 10 s to a year ahead, else 400 SCHEDULE_TIME; a zone is required', async () => {
    expect(await code(queue(make(), { send_at: later(5_000) }))).toEqual([
      400,
      'SCHEDULE_TIME',
    ]);
    expect(await code(queue(make(), { send_at: later(-60_000) }))).toEqual([
      400,
      'SCHEDULE_TIME',
    ]);
    expect(
      await code(queue(make(), { send_at: later(367 * 86400_000) })),
    ).toEqual([400, 'SCHEDULE_TIME']);
    await expect(
      validateDto(ScheduleMessageDto, {
        content: 'x',
        send_at: '2026-12-24T08:00:00+07:00',
      }),
    ).resolves.toBeTruthy();
    for (const send_at of ['2026-12-24T08:00:00', 'tomorrow', '', undefined])
      await expect(
        validateDto(ScheduleMessageDto, { content: 'x', send_at }),
      ).rejects.toThrow();
  });

  it('the send checks run when queued: a non-member cannot queue', async () => {
    const t = make({ member: false });
    expect(await code(queue(t))).toEqual([403, undefined]);
    expect(t.sched.rows).toHaveLength(0);
  });

  it('at most 100 queued per conversation (400 SCHEDULE_LIMIT)', async () => {
    const t = make();
    for (let i = 0; i < SCHEDULED_PER_CONVERSATION_MAX; i++)
      t.sched.rows.push({
        id: 1000 + i,
        sender_id: 'me',
        conversation_id: 7,
        status: 'pending',
        conversation: { hash: 'c' },
      });
    expect(await code(queue(t))).toEqual([400, 'SCHEDULE_LIMIT']);
  });
});

describe('B21 timer', () => {
  it('sends when due, as its sender, with the queued hash; deletes the row; tells the sender', async () => {
    const t = make();
    const q = await queue(t);
    expect(await t.svc.tick(NOW)).toBe(0); // not due yet
    expect(await t.svc.tick(new Date(NOW.getTime() + 61_000))).toBe(1);
    expect(t.create).toHaveBeenCalledTimes(1);
    expect(t.create.mock.calls[0][0].data).toMatchObject({
      hash: q.hash,
      sender_id: 'me',
    });
    expect(t.sched.rows).toHaveLength(0);
    expect(t.events.broadcastToConversation).toHaveBeenCalledWith(
      'c',
      expect.any(Array),
      'message:new',
      expect.objectContaining({ hash: q.hash, content: TEXT }),
    );
    expect(sentTo(t, 'scheduled:sent')[0][2]).toEqual({
      conversation_hash: 'c',
      hash: q.hash,
      message_hash: q.hash,
    });
  });

  it('re-checks membership when it fires (PM): a member who left gets failed + code, nothing is posted', async () => {
    const t = make();
    const q = await queue(t);
    t.conversations.assertMembership.mockRejectedValue(
      new ForbiddenException('left'),
    );
    expect(await t.svc.tick(new Date(NOW.getTime() + 61_000))).toBe(0);
    expect(t.create).not.toHaveBeenCalled();
    expect(t.sched.rows[0]).toMatchObject({
      status: 'failed',
      error_code: 'HTTP_403',
    });
    expect(sentTo(t, 'scheduled:failed')[0][2]).toEqual({
      conversation_hash: 'c',
      hash: q.hash,
      error_code: 'HTTP_403',
    });
    // a failed one is not retried by the timer
    await t.svc.tick(new Date(NOW.getTime() + 120_000));
    expect(t.create).not.toHaveBeenCalled();
  });

  it('a row another process claimed first is not sent twice', async () => {
    const t = make();
    await queue(t);
    t.sched.rows[0].status = 'sending';
    t.sched.rows[0].claimed_at = new Date();
    expect(await t.svc.tick(new Date(NOW.getTime() + 61_000))).toBe(0);
    expect(t.create).not.toHaveBeenCalled();
  });

  it('a send left half way (process died): posted → settled as sent; not posted → failed INTERRUPTED', async () => {
    const t = make();
    const a = await queue(t);
    const b = await queue(t);
    const at = new Date(NOW.getTime() + 600_000);
    for (const r of t.sched.rows)
      Object.assign(r, {
        status: 'sending',
        claimed_at: new Date(at.getTime() - SCHEDULE_STALE_MS - 1),
      });
    t.posted.add(a.hash);
    await t.svc.tick(at);
    expect(t.sched.rows.map((r) => [r.hash, r.status, r.error_code])).toEqual([
      [b.hash, 'failed', 'INTERRUPTED'],
    ]);
    expect(t.create).not.toHaveBeenCalled();
  });

  it('attachments proven when queued go through unchanged (waveform kept)', async () => {
    const t = make();
    await queue(t);
    const resolved = [
      {
        file_url: '/chat/u/me/a.ogg',
        file_type: 'audio',
        is_voice: true,
        size: 9,
        width: null,
        height: null,
        duration_ms: 900,
        waveform: new Uint8Array([1, 2, 3]),
      },
    ];
    jest.spyOn(t.msgs, 'prepareSend').mockImplementationOnce(async () => ({
      conversation: { id: 7, hash: 'c', members: [] } as never,
      topic: null,
      repliedMessage: null,
      quote: null,
      attachments: resolved,
      mentions: [],
    }));
    const q2 = await queue(t, {
      content: undefined,
      attachments: [{ file_url: 'signed' }] as never,
    });
    const spy = jest.spyOn(t.msgs, 'sendMessage');
    await t.svc.tick(new Date(NOW.getTime() + 61_000));
    const call = spy.mock.calls.find((c) => c[3]?.hash === q2.hash)!;
    expect(call[3]).toMatchObject({
      scheduled: true,
      resolved: [{ ...resolved[0], waveform: new Uint8Array([1, 2, 3]) }],
    });
    expect(t.create.mock.calls[1][0].data.attachments.create[0].file_url).toBe(
      '/chat/u/me/a.ogg',
    );
  });
});

describe('B21 list, cancel, send now', () => {
  it('lists only my own, decrypted', async () => {
    const t = make();
    await queue(t);
    const l = await t.svc.list('me', 'c');
    expect(l.data.map((d) => d.content)).toEqual([TEXT]);
    expect(t.sched.findMany.mock.calls.at(-1)![0].where).toMatchObject({
      sender_id: 'me',
    });
    expect((await t.svc.list('sok', 'c')).data).toEqual([]);
  });

  it('cancel deletes it (pending or failed); being sent → 409; someone else’s or none → 404', async () => {
    const t = make();
    const q = await queue(t);
    expect(await code(t.svc.cancel('sok', 'c', q.hash))).toEqual([
      404,
      'SCHEDULE_NOT_FOUND',
    ]);
    t.sched.rows[0].status = 'sending';
    expect(await code(t.svc.cancel('me', 'c', q.hash))).toEqual([
      409,
      'SCHEDULE_SENDING',
    ]);
    t.sched.rows[0].status = 'failed';
    await t.svc.cancel('me', 'c', q.hash);
    expect(t.sched.rows).toHaveLength(0);
    expect(sentTo(t, 'scheduled:canceled')[0]).toEqual([
      ['me'],
      'scheduled:canceled',
      { conversation_hash: 'c', hash: q.hash },
    ]);
    expect(await code(t.svc.cancel('me', 'c', q.hash))).toEqual([
      404,
      'SCHEDULE_NOT_FOUND',
    ]);
    await t.svc.tick(new Date(NOW.getTime() + 61_000));
    expect(t.create).not.toHaveBeenCalled();
  });

  it('send now: posts at once through the checks; a refusal comes back and leaves it failed', async () => {
    const t = make();
    const q = await queue(t);
    const m = await t.svc.sendNow('me', 'c', q.hash);
    expect(m.hash).toBe(q.hash);
    expect(t.sched.rows).toHaveLength(0);
    const u = make();
    const q2 = await queue(u);
    u.conversations.assertMembership.mockRejectedValue(
      new ForbiddenException('left'),
    );
    expect(await code(u.svc.sendNow('me', 'c', q2.hash))).toEqual([
      403,
      undefined,
    ]);
    expect(u.sched.rows[0].status).toBe('failed');
    expect(await code(make().svc.sendNow('me', 'c', 'nope'))).toEqual([
      404,
      'SCHEDULE_NOT_FOUND',
    ]);
  });
});

describe('B22 silent send', () => {
  const mention = { user_id: 'sok', offset: 0, length: 4 };
  it('stored and answered is_silent; the mention event says so; no mobile push', async () => {
    const t = make();
    const r = await t.msgs.sendMessage('me', 'c', {
      content: '@sok Board!',
      silent: true,
      mentions: [mention],
    });
    expect(t.create.mock.calls[0][0].data.is_silent).toBe(true);
    expect(r.is_silent).toBe(true);
    expect(sentTo(t, 'mention:new')[0][2]).toMatchObject({ is_silent: true });
    expect(t.push.send).not.toHaveBeenCalled();
  });
  it('without silent: as before (push asked, is_silent false, column untouched)', async () => {
    const t = make();
    const r = await t.msgs.sendMessage('me', 'c', {
      content: '@sok Board!',
      mentions: [mention],
    });
    expect(t.create.mock.calls[0][0].data).not.toHaveProperty('is_silent');
    expect(r.is_silent).toBe(false);
    expect(t.push.send).toHaveBeenCalledTimes(1);
  });
  it('a scheduled silent message goes out silent', async () => {
    const t = make();
    await queue(t, { silent: true });
    await t.svc.tick(new Date(NOW.getTime() + 61_000));
    expect(t.create.mock.calls[0][0].data.is_silent).toBe(true);
  });
  it('silent must be a boolean (REST and socket)', async () => {
    await expect(
      validateDto(SendMessageDto, { content: 'x', silent: 'yes' }),
    ).rejects.toThrow();
    await expect(
      validateDto(WsSendMessageDto, {
        conversation_hash: 'c',
        body: 'x',
        silent: true,
      }),
    ).resolves.toBeTruthy();
    await expect(
      validateDto(WsSendMessageDto, {
        conversation_hash: 'c',
        body: 'x',
        silent: 1,
      }),
    ).rejects.toThrow();
  });
  it('the rate limit is spent when queued, not again by the timer', async () => {
    const t = make();
    await queue(t);
    const n = (chatRateLimiter.assert as jest.Mock).mock.calls.length;
    await t.svc.tick(new Date(NOW.getTime() + 61_000));
    expect((chatRateLimiter.assert as jest.Mock).mock.calls.length).toBe(n);
  });
});

describe('sec P3 #6 scheduled sends: a few per sender per pass, fairly', () => {
  it('10 due for one sender and 1 for another: 4 + 1, then 4, then 2; the other is not held up', async () => {
    const t = make();
    for (let i = 0; i < 10; i++) await queue(t);
    await t.svc.schedule(
      'sok',
      'c',
      { content: TEXT, send_at: later(60_001) },
      NOW,
    );
    const at = new Date(NOW.getTime() + 61_000);
    expect(await t.svc.tick(at)).toBe(SCHEDULE_PER_SENDER + 1);
    expect(t.sched.rows.some((r) => r.sender_id === 'sok')).toBe(false);
    expect(await t.svc.tick(at)).toBe(4);
    expect(await t.svc.tick(at)).toBe(2);
    expect(await t.svc.tick(at)).toBe(0);
  });

  it('the oldest of each sender go first', async () => {
    const t = make();
    const first = await queue(t, { send_at: later(10_000) });
    for (let i = 0; i < 5; i++) await queue(t);
    await t.svc.tick(new Date(NOW.getTime() + 61_000));
    expect(t.create.mock.calls[0][0].data.hash).toBe(first.hash);
  });
});

describe('sec P3 #4 scheduled: the "no preview" choice waits with the message', () => {
  it('link_preview false is kept in the sealed payload and passed to the send', async () => {
    const t = make();
    const spy = jest.spyOn(t.msgs, 'sendMessage');
    await queue(t, { content: 'see https://a.kh', link_preview: false });
    await queue(t, { content: 'see https://b.kh' });
    await t.svc.tick(new Date(NOW.getTime() + 61_000));
    expect(spy.mock.calls.map((c) => c[2].link_preview)).toEqual([false, true]);
  });
});

describe('sec P3 low: the 100 cap is counted under a lock', () => {
  it("locks the sender's own membership row, then counts and inserts in that transaction", async () => {
    const t = make();
    await queue(t);
    const lock = (t.prisma.$queryRaw as jest.Mock).mock.calls[0] as any[];
    expect((lock[0] as string[]).join('?')).toBe(
      'SELECT id FROM conversation_members WHERE conversation_id = ? AND user_id = ? FOR UPDATE',
    );
    expect(lock.slice(1)).toEqual([7, 'me']);
    expect(t.prisma.$transaction).toHaveBeenCalledWith(expect.any(Function));
    const order = [
      (t.prisma.$queryRaw as jest.Mock).mock.invocationCallOrder[0],
      t.sched.count.mock.invocationCallOrder[0],
      t.sched.create.mock.invocationCallOrder[0],
    ];
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('at the cap: nothing written, nothing told', async () => {
    const t = make();
    for (let i = 0; i < SCHEDULED_PER_CONVERSATION_MAX; i++)
      t.sched.rows.push({ id: 2000 + i, sender_id: 'me', conversation_id: 7 });
    expect(await code(queue(t))).toEqual([400, 'SCHEDULE_LIMIT']);
    expect(t.sched.create).not.toHaveBeenCalled();
    expect(t.events.notifyUsers).not.toHaveBeenCalled();
    expect(t.sched.rows).toHaveLength(SCHEDULED_PER_CONVERSATION_MAX);
  });
});
