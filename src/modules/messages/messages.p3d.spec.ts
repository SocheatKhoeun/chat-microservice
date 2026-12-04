/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call, @typescript-eslint/require-await */
import { ForbiddenException, HttpException } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { Prisma } from '../../../generated/prisma/client';
import { MessagesService } from './messages.service';
import { MessageResponseDto } from './messages.model';
import { PollsService } from './polls.service';
import {
  CreatePollDto,
  PollVoteDto,
  maskOf,
  optionsOf,
  pollFallback,
  pollView,
} from './polls.model';
import { validateDto } from '../../common/utils/validate-dto.util';
import { setMessageKeyringForTest } from '../../common/utils/message-keyring';
import { chatRateLimiter } from '../../common/services/rate-limit/rate-limit';

// P3d (messages-telegram, G's server order 2026-12-05): B23 polls and quizzes as a text message with a poll field.
// PM rules: one vote per user per poll by a unique key; no vote after close or after leaving; quiz answers hidden
// until the user votes.

const NOW = new Date('2026-12-05T10:00:00.000Z');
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
const p2002 = () =>
  new Prisma.PrismaClientKnownRequestError('dup', {
    code: 'P2002',
    clientVersion: 'x',
  });

function make() {
  const messages: Row[] = [];
  const polls: Row[] = [];
  const votes: Row[] = [];
  const members = [
    { user_id: 'me', left_at: null as Date | null, role: 'member' },
    { user_id: 'sok', left_at: null as Date | null, role: 'member' },
    { user_id: 'dara', left_at: null as Date | null, role: 'member' },
    { user_id: 'boss', left_at: null as Date | null, role: 'admin' },
  ];
  const withPoll = (m: Row) => {
    const p = polls.find((x) => x.message_id === m.id);
    return {
      ...m,
      poll: p
        ? {
            ...p,
            _count: { votes: votes.filter((v) => v.poll_id === p.id).length },
          }
        : null,
    };
  };
  const inSet = (w: any, v: unknown) =>
    w?.in ? w.in.includes(v) : w === undefined || w === v;
  const prisma: any = {
    $queryRaw: jest.fn(async () => []),
    messages: {
      create: jest.fn(async ({ data }: any) => {
        const m = {
          id: messages.length + 1,
          hash: data.hash,
          conversation_id: 7,
          sender_id: data.sender_id,
          type: data.type,
          message_conent: data.message_conent ?? null,
          message_key: data.message_key ?? null,
          is_silent: data.is_silent ?? false,
          replied_message_id: null,
          original_sender_id: null,
          topic_id: null,
          deleted_at: null,
          edited_at: null,
          is_pinned: false,
          created_at: NOW,
          updated_at: NOW,
        };
        messages.push(m);
        if (data.poll)
          polls.push({
            id: polls.length + 1,
            message_id: m.id,
            closed_at: null,
            closed_by: null,
            ...data.poll.create,
          });
        return {
          ...withPoll(m),
          replied_message: null,
          attachments: [],
          reactions: [],
          reads: [],
          deliveries: [],
          mentions: [],
        };
      }),
      findUnique: jest.fn(async ({ where }: any) => {
        const m = messages.find((x) => x.hash === where.hash);
        return m ? withPoll(m) : null;
      }),
    },
    message_polls: {
      findUnique: jest.fn(
        async ({ where }: any) => polls.find((p) => p.id === where.id) ?? null,
      ),
      findMany: jest.fn(async ({ where }: any) =>
        polls
          .filter((p) => inSet(where.message_id, p.message_id))
          .map((p) => ({
            ...p,
            _count: { votes: votes.filter((v) => v.poll_id === p.id).length },
          })),
      ),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const hit = polls.filter(
          (p) =>
            p.id === where.id &&
            (where.closed_at !== null || p.closed_at === null),
        );
        hit.forEach((p) => Object.assign(p, data));
        return { count: hit.length };
      }),
    },
    poll_votes: {
      create: jest.fn(async ({ data }: any) => {
        if (
          votes.some(
            (v) => v.poll_id === data.poll_id && v.user_id === data.user_id,
          )
        )
          throw p2002();
        votes.push({ id: votes.length + 1, ...data });
        return data;
      }),
      deleteMany: jest.fn(async ({ where }: any) => {
        const hit = votes.filter(
          (v) => v.poll_id === where.poll_id && v.user_id === where.user_id,
        );
        hit.forEach((v) => votes.splice(votes.indexOf(v), 1));
        return { count: hit.length };
      }),
      findMany: jest.fn(async ({ where }: any) =>
        votes.filter(
          (v) =>
            inSet(where.poll_id, v.poll_id) && inSet(where.user_id, v.user_id),
        ),
      ),
      groupBy: jest.fn(async ({ where }: any) => {
        const g = new Map<string, Row>();
        for (const v of votes.filter((x) => inSet(where.poll_id, x.poll_id))) {
          const k = `${v.poll_id}|${v.options}`;
          g.set(k, {
            poll_id: v.poll_id,
            options: v.options,
            _count: { _all: (g.get(k)?._count._all ?? 0) + 1 },
          });
        }
        return [...g.values()];
      }),
    },
    message_attachments: { findFirst: jest.fn(async () => null) },
  };
  prisma.$transaction = jest.fn(async (fn: any) => fn(prisma));
  const conversations = {
    assertNotPendingRequester: jest.fn(),
    assertMembership: jest.fn(async (_h: string, user: string) => {
      if (!members.some((m) => m.user_id === user && !m.left_at))
        throw new ForbiddenException('not a member');
      return { id: 7, hash: 'c', name: 'Team', type: 'group', members };
    }),
  };
  const events = {
    notifyUsers: jest.fn(),
    broadcastToConversation: jest.fn(),
    safeBroadcast: (fn: () => void) => fn(),
  };
  const setting = { getFileBaseUrl: jest.fn().mockResolvedValue('http://s3') };
  const msgs = new MessagesService(
    prisma,
    setting as never,
    conversations as never,
    events as never,
    { assertNotBlocked: jest.fn() } as never,
    { send: jest.fn() } as never,
  );
  const svc = new PollsService(
    prisma,
    conversations as never,
    events as never,
    msgs,
  );
  return { svc, msgs, prisma, polls, votes, members, events, messages };
}
const code = async (p: Promise<unknown>) => {
  const e = (await p.catch((x: unknown) => x)) as HttpException;
  expect(e).toBeInstanceOf(HttpException);
  return [e.getStatus(), (e.getResponse() as { code?: string }).code];
};
const POLL = {
  question: 'Lunch?',
  options: ['Rice', 'Noodles', 'Soup'],
} as CreatePollDto;
const QUIZ = {
  question: 'Capital of Cambodia?',
  options: ['Siem Reap', 'Phnom Penh'],
  quiz: { correct_option: 1, explanation: 'Since 1866' },
} as CreatePollDto;

describe('helpers', () => {
  it('bitmask both ways; fallback text for old apps', () => {
    expect(maskOf([0, 2])).toBe(5);
    expect(optionsOf(5, 3)).toEqual([0, 2]);
    expect(
      pollFallback({ question: 'Lunch?', options: ['Rice', 'Soup'] }, false),
    ).toBe('📊 Lunch?\n\n1. Rice\n2. Soup');
    expect(
      pollFallback({ question: 'Q', options: ['a', 'b'] }, true).startsWith(
        '❓ Q',
      ),
    ).toBe(true);
  });
  it('input: 2-10 options of 1-100 chars, question 1-300, closes_at needs a zone, vote indexes 0-9', async () => {
    await expect(validateDto(CreatePollDto, POLL)).resolves.toBeTruthy();
    for (const bad of [
      { ...POLL, options: ['one'] },
      { ...POLL, options: Array.from({ length: 11 }, (_, i) => `o${i}`) },
      { ...POLL, options: ['a', '   '] },
      { ...POLL, options: ['a', 'x'.repeat(101)] },
      { ...POLL, question: '' },
      { ...POLL, question: 'q'.repeat(301) },
      { ...POLL, closes_at: '2026-12-06T10:00:00' },
      { ...POLL, quiz: { correct_option: -1 } },
      { ...POLL, quiz: { correct_option: 0, explanation: 'e'.repeat(201) } },
    ])
      await expect(validateDto(CreatePollDto, bad)).rejects.toThrow();
    for (const options of [[], [10], [-1], ['0'], [1.5]])
      await expect(validateDto(PollVoteDto, { options })).rejects.toThrow();
  });
});

describe('create', () => {
  it('a text message with the fallback as content, the spec encrypted, a poll field for new apps', async () => {
    const t = make();
    const m = await t.svc.create('me', 'c', POLL, NOW);
    const created = t.prisma.messages.create.mock.calls[0][0].data;
    expect(created.type).toBe('text');
    expect(JSON.stringify(created.poll.create)).not.toContain('Noodles');
    expect(created.poll.create).toMatchObject({
      option_count: 3,
      is_anonymous: true,
      allows_multiple: false,
      is_quiz: false,
    });
    expect(m.content).toBe('📊 Lunch?\n\n1. Rice\n2. Noodles\n3. Soup');
    expect(m).toBeInstanceOf(MessageResponseDto);
    expect(m.poll).toMatchObject({
      question: 'Lunch?',
      results_visible: true,
      my_options: null,
      total_voters: 0,
    });
    // everyone else got the message with no results in it
    const sent = t.events.broadcastToConversation.mock
      .calls[0][3] as MessageResponseDto;
    expect(sent.poll).toMatchObject({
      question: 'Lunch?',
      results_visible: false,
      correct_option: null,
    });
  });
  it('refused: same option twice, a multi-answer quiz, a quiz answer out of range, closes_at too soon', async () => {
    const t = make();
    expect(
      await code(
        t.svc.create('me', 'c', { ...POLL, options: ['Rice', 'rice'] }, NOW),
      ),
    ).toEqual([400, 'POLL_OPTIONS']);
    expect(
      await code(
        t.svc.create('me', 'c', { ...QUIZ, allows_multiple: true }, NOW),
      ),
    ).toEqual([400, 'POLL_QUIZ']);
    expect(
      await code(
        t.svc.create('me', 'c', { ...QUIZ, quiz: { correct_option: 5 } }, NOW),
      ),
    ).toEqual([400, 'POLL_QUIZ']);
    expect(
      await code(
        t.svc.create(
          'me',
          'c',
          {
            ...POLL,
            closes_at: new Date(NOW.getTime() + 5000).toISOString(),
          },
          NOW,
        ),
      ),
    ).toEqual([400, 'POLL_CLOSE_TIME']);
    expect(t.messages).toHaveLength(0);
  });
  it('a poll cannot be edited (400 POLL_NOT_EDITABLE)', async () => {
    const t = make();
    const m = await t.svc.create('me', 'c', POLL, NOW);
    expect(
      await code(
        t.msgs.editMessage('me', 'c', m.hash!, { content: 'changed' }),
      ),
    ).toEqual([400, 'POLL_NOT_EDITABLE']);
  });
});

describe('vote (PM rules)', () => {
  it('counts after voting; others see the voter count only; a "refresh" event carries no results', async () => {
    const t = make();
    const m = await t.svc.create('me', 'c', POLL, NOW);
    expect((await t.svc.get('sok', 'c', m.hash!)).results_visible).toBe(false);
    const v = await t.svc.vote('sok', 'c', m.hash!, { options: [1] });
    expect(v).toMatchObject({
      my_options: [1],
      results_visible: true,
      total_voters: 1,
    });
    expect(v.options.map((o) => o.voters)).toEqual([0, 1, 0]);
    expect(v.options[1].user_ids).toBeNull(); // anonymous
    const dara = await t.svc.get('dara', 'c', m.hash!);
    expect(dara).toMatchObject({
      total_voters: 1,
      results_visible: false,
      my_options: null,
    });
    expect(dara.options.every((o) => o.voters === null)).toBe(true);
    const ev = t.events.broadcastToConversation.mock.calls.at(-1)!;
    expect(ev[2]).toBe('poll:updated');
    expect(ev[3]).toEqual({
      conversation_hash: 'c',
      message_hash: m.hash,
      total_voters: 1,
      is_closed: false,
    });
  });
  it('one vote per user per poll (unique key → 409 POLL_ALREADY_VOTED)', async () => {
    const t = make();
    const m = await t.svc.create('me', 'c', POLL, NOW);
    await t.svc.vote('sok', 'c', m.hash!, { options: [0] });
    expect(
      await code(t.svc.vote('sok', 'c', m.hash!, { options: [2] })),
    ).toEqual([409, 'POLL_ALREADY_VOTED']);
    expect(t.votes).toHaveLength(1);
  });
  it('no vote after it closes (closed by hand or by time), under the row lock', async () => {
    const t = make();
    const m = await t.svc.create('me', 'c', POLL, NOW);
    await t.svc.close('me', 'c', m.hash!);
    expect(
      await code(t.svc.vote('sok', 'c', m.hash!, { options: [0] })),
    ).toEqual([409, 'POLL_CLOSED']);
    expect(t.prisma.$queryRaw).toHaveBeenCalled();
    const u = make();
    const m2 = await u.svc.create('me', 'c', {
      ...POLL,
      closes_at: new Date(Date.now() + 60_000).toISOString(),
    });
    u.polls[0].closes_at = new Date(Date.now() - 1);
    expect(
      await code(u.svc.vote('sok', 'c', m2.hash!, { options: [0] })),
    ).toEqual([409, 'POLL_CLOSED']);
    expect(u.votes).toHaveLength(0);
  });
  it('no vote after leaving the chat', async () => {
    const t = make();
    const m = await t.svc.create('me', 'c', POLL, NOW);
    t.members.find((x) => x.user_id === 'sok')!.left_at = NOW;
    expect(
      await code(t.svc.vote('sok', 'c', m.hash!, { options: [0] })),
    ).toEqual([403, undefined]);
    expect(t.votes).toHaveLength(0);
  });
  it('options: one unless the poll allows several; distinct; inside the poll', async () => {
    const t = make();
    const m = await t.svc.create('me', 'c', POLL, NOW);
    expect(
      await code(t.svc.vote('sok', 'c', m.hash!, { options: [0, 1] })),
    ).toEqual([400, 'POLL_OPTIONS']);
    expect(
      await code(t.svc.vote('sok', 'c', m.hash!, { options: [3] })),
    ).toEqual([400, 'POLL_OPTIONS']);
    const multi = await t.svc.create(
      'me',
      'c',
      { ...POLL, allows_multiple: true, is_anonymous: false },
      NOW,
    );
    expect(
      await code(t.svc.vote('sok', 'c', multi.hash!, { options: [1, 1] })),
    ).toEqual([400, 'POLL_OPTIONS']);
    await t.svc.vote('sok', 'c', multi.hash!, { options: [0, 2] });
    const v = await t.svc.vote('dara', 'c', multi.hash!, { options: [2] });
    expect(v.options.map((o) => [o.voters, o.user_ids])).toEqual([
      [1, ['sok']],
      [0, []],
      [2, ['sok', 'dara']],
    ]);
    expect(v.total_voters).toBe(2);
  });
  it('retract: open polls only, never a quiz; then a new vote is allowed', async () => {
    const t = make();
    const m = await t.svc.create('me', 'c', POLL, NOW);
    expect(await code(t.svc.retract('sok', 'c', m.hash!))).toEqual([
      404,
      'POLL_NOT_VOTED',
    ]);
    await t.svc.vote('sok', 'c', m.hash!, { options: [0] });
    expect((await t.svc.retract('sok', 'c', m.hash!)).my_options).toBeNull();
    await t.svc.vote('sok', 'c', m.hash!, { options: [2] });
    await t.svc.close('me', 'c', m.hash!);
    expect(await code(t.svc.retract('sok', 'c', m.hash!))).toEqual([
      409,
      'POLL_CLOSED',
    ]);
    const q = await t.svc.create('me', 'c', QUIZ, NOW);
    await t.svc.vote('sok', 'c', q.hash!, { options: [0] });
    expect(await code(t.svc.retract('sok', 'c', q.hash!))).toEqual([
      400,
      'POLL_QUIZ_FINAL',
    ]);
  });
  it('a deleted poll message is gone for voting', async () => {
    const t = make();
    const m = await t.svc.create('me', 'c', POLL, NOW);
    t.messages[0].deleted_at = NOW;
    expect(
      await code(t.svc.vote('sok', 'c', m.hash!, { options: [0] })),
    ).toEqual([404, 'POLL_NOT_FOUND']);
  });
});

describe('quiz answers hidden until the user votes (PM)', () => {
  it('hidden before, shown after voting (right or wrong), to its maker, and to all once closed', async () => {
    const t = make();
    const q = await t.svc.create('me', 'c', QUIZ, NOW);
    expect(q.poll).toMatchObject({
      is_quiz: true,
      correct_option: 1,
      explanation: 'Since 1866',
    }); // its maker
    const before = await t.svc.get('sok', 'c', q.hash!);
    expect(before).toMatchObject({
      correct_option: null,
      explanation: null,
      results_visible: false,
    });
    const wrong = await t.svc.vote('sok', 'c', q.hash!, { options: [0] });
    expect(wrong).toMatchObject({
      my_options: [0],
      correct_option: 1,
      explanation: 'Since 1866',
    });
    expect((await t.svc.get('dara', 'c', q.hash!)).correct_option).toBeNull();
    await t.svc.close('me', 'c', q.hash!);
    expect((await t.svc.get('dara', 'c', q.hash!)).correct_option).toBe(1);
  });
  it('the broadcast and the base message never carry the answer', () => {
    const row = {
      id: 1,
      message_id: 1,
      option_count: 2,
      is_anonymous: true,
      allows_multiple: false,
      is_quiz: true,
      closes_at: null,
      closed_at: null,
      payload: '',
      payload_key: null,
    };
    expect(
      pollView(row, { userId: null, creatorId: 'me', myMask: null }),
    ).toBeNull(); // unreadable payload: no poll at all
  });
});

describe('close', () => {
  it('its maker or an admin; another member 403; twice is fine; event poll:closed', async () => {
    const t = make();
    const m = await t.svc.create('me', 'c', POLL, NOW);
    expect(await code(t.svc.close('sok', 'c', m.hash!))).toEqual([
      403,
      'POLL_CLOSE_DENIED',
    ]);
    const c = await t.svc.close('boss', 'c', m.hash!);
    expect(c).toMatchObject({ is_closed: true, results_visible: true });
    expect(t.polls[0].closed_by).toBe('boss');
    await t.svc.close('me', 'c', m.hash!);
    expect(t.polls[0].closed_by).toBe('boss');
    expect(t.events.broadcastToConversation.mock.calls.at(-1)![2]).toBe(
      'poll:closed',
    );
  });
});

describe('list carries each viewer’s own view', () => {
  it('my vote and counts for polls I voted on; nothing extra for others; messages without polls untouched', async () => {
    const t = make();
    const a = await t.svc.create('me', 'c', POLL, NOW);
    const b = await t.svc.create('me', 'c', QUIZ, NOW);
    const plain = await t.msgs.sendMessage('me', 'c', { content: 'hi' });
    await t.svc.vote('sok', 'c', a.hash!, { options: [2] });
    const list = {
      data: [a, b, plain].map((m) => ({
        ...m,
        poll: m.poll ? { ...m.poll, my_options: null } : null,
      })),
      next_cursor: null,
    } as never;
    const r = await t.svc.withViews('sok', list);
    const [pa, pb, pp] = (r as any).data;
    expect(pa.poll).toMatchObject({ my_options: [2], results_visible: true });
    expect(pa.poll.options.map((o: any) => o.voters)).toEqual([0, 0, 1]);
    expect(pb.poll).toMatchObject({
      my_options: null,
      correct_option: null,
      results_visible: false,
    });
    expect(pp.poll).toBeNull();
  });
});

describe('sec P3 #7 + #9 polls', () => {
  it('#7 closing twice: one poll:closed only; close and retract spend the send budget', async () => {
    const spy = jest.spyOn(chatRateLimiter, 'assert');
    const t = make();
    const m = await t.svc.create('me', 'c', POLL, NOW);
    spy.mockClear();
    await t.svc.close('me', 'c', m.hash!);
    const again = await t.svc.close('me', 'c', m.hash!);
    expect(again.is_closed).toBe(true);
    const closed = t.events.broadcastToConversation.mock.calls.filter(
      (c: any[]) => c[2] === 'poll:closed',
    );
    expect(closed).toHaveLength(1);
    expect(spy).toHaveBeenCalledWith('send', 'me');
    spy.mockClear();
    const q = await t.svc.create('me', 'c', POLL, NOW);
    await t.svc.vote('sok', 'c', q.hash!, { options: [1] });
    spy.mockClear();
    await t.svc.retract('sok', 'c', q.hash!);
    expect(spy).toHaveBeenCalledWith('send', 'sok');
  });

  it('#9 a poll in a deleted topic: 404 to read and to vote', async () => {
    const t = make();
    const m = await t.svc.create('me', 'c', POLL, NOW);
    t.messages[0].topic = { status: 2 };
    expect(await code(t.svc.get('sok', 'c', m.hash!))).toEqual([
      404,
      'POLL_NOT_FOUND',
    ]);
    expect(
      await code(t.svc.vote('sok', 'c', m.hash!, { options: [0] })),
    ).toEqual([404, 'POLL_NOT_FOUND']);
    t.messages[0].topic = { status: 1 };
    expect((await t.svc.get('sok', 'c', m.hash!)).question).toBe('Lunch?');
  });

  it('#9 a vote into a direct chat with a block: 403, no vote', async () => {
    const t = make();
    const m = await t.svc.create('me', 'c', POLL, NOW);
    t.messages[0].topic = null;
    const blocks = (t.msgs as any).blocksService;
    blocks.assertNotBlocked = jest.fn(async () => {
      throw new ForbiddenException('blocked');
    });
    const conv = await (t.svc as any).conversationsService.assertMembership(
      'c',
      'sok',
    );
    (t.svc as any).conversationsService.assertMembership = jest.fn(
      async () => ({
        ...conv,
        type: 'direct',
      }),
    );
    await expect(
      t.svc.vote('sok', 'c', m.hash!, { options: [0] }),
    ).rejects.toThrow('blocked');
    expect(blocks.assertNotBlocked).toHaveBeenCalled();
    expect(t.votes).toHaveLength(0);
  });
});
