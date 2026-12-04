/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument, @typescript-eslint/require-await */
import { HttpException } from '@nestjs/common';
import { Prisma } from '../../../generated/prisma/client';
import {
  MessagesService,
  REACTIONS_PER_USER_MAX,
  notHiddenFor,
} from './messages.service';
import {
  DeleteMessageQueryDto,
  ReactToMessageDto,
  RemoveReactionQueryDto,
} from './messages.model';
import { validateDto } from '../../common/utils/validate-dto.util';
import {
  RATE_DEFAULTS,
  chatRateLimiter,
} from '../../common/services/rate-limit/rate-limit';

// P3a (messages-telegram, G's server order 2026-12-05): B9 several reactions per user (one row per emoji, the old
// "replace" call unchanged for app 1.3.1) and B7 "delete for me" (a per-user hide left out of lists and counts).

type Reaction = {
  id: number;
  hash: string;
  message_id: number;
  user_id: string;
  reaction: string;
  created_at: Date;
  updated_at: Date;
};

const message = {
  id: 1,
  hash: 'm1',
  conversation_id: 7,
  sender_id: 'other',
  deleted_at: null,
  attachments: [],
  reactions: [],
  reads: [],
  deliveries: [],
  mentions: [],
  replied_message: null,
};

function make() {
  let seq = 0;
  const rows: Reaction[] = [];
  const hides: { message_id: number; user_id: string }[] = [];
  const match = (r: Reaction, w: any) =>
    (w.message_id === undefined || r.message_id === w.message_id) &&
    (w.user_id === undefined || r.user_id === w.user_id) &&
    (w.reaction === undefined ||
      (typeof w.reaction === 'string'
        ? r.reaction === w.reaction
        : r.reaction !== w.reaction.not));
  const dup = () =>
    new Prisma.PrismaClientKnownRequestError('dup', {
      code: 'P2002',
      clientVersion: 'test',
    });
  const create = jest.fn(async ({ data }: { data: any }) => {
    if (
      rows.some(
        (r) =>
          r.message_id === data.message_id &&
          r.user_id === data.user_id &&
          r.reaction === data.reaction,
      )
    )
      throw dup();
    const r = {
      id: ++seq,
      created_at: new Date(),
      updated_at: new Date(),
      ...data,
    };
    rows.push(r);
    return r;
  });
  const message_reactions = {
    findMany: jest.fn(async ({ where }: any) =>
      rows.filter((r) => match(r, where)),
    ),
    findUniqueOrThrow: jest.fn(async ({ where }: any) => {
      const k = where.message_id_user_id_reaction;
      const r = rows.find((x) => match(x, k));
      if (!r) throw new Error('not found');
      return r;
    }),
    create,
    deleteMany: jest.fn(async ({ where }: any) => {
      let count = 0;
      for (let i = rows.length - 1; i >= 0; i--)
        if (match(rows[i], where)) {
          rows.splice(i, 1);
          count++;
        }
      return { count };
    }),
    upsert: jest.fn(async ({ where, create: data }: any) => {
      const k = where.message_id_user_id_reaction;
      return rows.find((x) => match(x, k)) ?? create({ data });
    }),
  };
  const message_hides = {
    createMany: jest.fn(async ({ data, skipDuplicates }: any) => {
      let count = 0;
      for (const d of data) {
        const has = hides.some(
          (h) => h.message_id === d.message_id && h.user_id === d.user_id,
        );
        if (has && !skipDuplicates) throw dup();
        if (!has) {
          hides.push(d);
          count++;
        }
      }
      return { count };
    }),
  };
  const findMany = jest.fn(async (args: any) => (args ? [] : []) as unknown[]);
  const prisma = {
    messages: {
      findUnique: jest.fn(async () => message),
      findMany,
    },
    message_reactions,
    message_hides,
    // sec P3 #8: the row lock of an add
    $queryRaw: jest.fn(async () => []),
    // sequential like a real batch transaction; a callback gets this client (sec P3 #8)
    $transaction: jest.fn(async (ops: any): Promise<unknown> => {
      if (typeof ops === 'function')
        return (ops as (c: unknown) => Promise<unknown>)(prisma);
      const out: unknown[] = [];
      for (const op of ops) out.push(await op);
      return out;
    }),
  };
  const events = {
    notifyUser: jest.fn(),
    broadcastToConversation: jest.fn(),
    safeBroadcast: (fn: () => void) => fn(),
  };
  const assertMembership = jest.fn().mockResolvedValue({
    id: 7,
    hash: 'c',
    type: 'group',
    members: [
      { user_id: 'me', left_at: null },
      { user_id: 'other', left_at: null },
    ],
  });
  const svc = new MessagesService(
    prisma as never,
    { getFileBaseUrl: jest.fn().mockResolvedValue('http://s3') } as never,
    { assertNotPendingRequester: jest.fn(), assertMembership } as never,
    events as never,
    { assertNotBlocked: jest.fn() } as never,
    { send: jest.fn() } as never,
  );
  const mine = () =>
    rows.filter((r) => r.user_id === 'me').map((r) => r.reaction);
  return { svc, rows, hides, events, prisma, findMany, assertMembership, mine };
}

const react = (svc: MessagesService, reaction: string, add?: boolean) =>
  svc.reactToMessage('me', 'c', 'm1', {
    reaction,
    ...(add === undefined ? {} : { add }),
  });
const codeOf = async (p: Promise<unknown>) => {
  const e = (await p.catch((x: unknown) => x)) as HttpException;
  expect(e).toBeInstanceOf(HttpException);
  return [e.getStatus(), (e.getResponse() as { code?: string }).code];
};

describe('B9 several reactions per user', () => {
  it('the old call (no add) still replaces: one reaction per user, as app 1.3.1 expects', async () => {
    const t = make();
    await react(t.svc, '👍');
    await react(t.svc, '😂');
    expect(t.mine()).toEqual(['😂']);
    // the same emoji again keeps one row
    await react(t.svc, '😂');
    expect(t.mine()).toEqual(['😂']);
    const last = t.events.broadcastToConversation.mock.calls.at(-1);
    expect(last?.[2]).toBe('reaction:added');
    expect(last?.[3]).toEqual({
      conversation_hash: 'c',
      message_hash: 'm1',
      user_id: 'me',
      reaction: '😂',
      add: false,
    });
  });

  it('add=true puts emoji next to each other, up to the cap; the same one twice is a no-op', async () => {
    const t = make();
    await react(t.svc, '👍', true);
    await react(t.svc, '😂', true);
    const before = t.events.broadcastToConversation.mock.calls.length;
    const again = await react(t.svc, '👍', true);
    expect(again.reaction).toBe('👍');
    expect(t.events.broadcastToConversation.mock.calls.length).toBe(before);
    await react(t.svc, '🔥', true);
    expect(t.mine()).toEqual(['👍', '😂', '🔥']);
    expect(REACTIONS_PER_USER_MAX).toBe(3);
    expect(await codeOf(react(t.svc, '🎉', true))).toEqual([
      400,
      'REACTION_LIMIT',
    ]);
    expect(t.mine()).toHaveLength(3);
    // the old call afterwards leaves only its emoji
    await react(t.svc, '🎉');
    expect(t.mine()).toEqual(['🎉']);
  });

  it("other users' reactions are never touched", async () => {
    const t = make();
    t.rows.push({
      id: 99,
      hash: 'x',
      message_id: 1,
      user_id: 'other',
      reaction: '👍',
      created_at: new Date(),
      updated_at: new Date(),
    });
    await react(t.svc, '😂');
    await t.svc.removeReaction('me', 'c', 'm1');
    expect(t.rows.map((r) => [r.user_id, r.reaction])).toEqual([
      ['other', '👍'],
    ]);
  });

  it('a second add of the same emoji at the same moment answers the first row (P2002)', async () => {
    const t = make();
    t.prisma.message_reactions.findMany.mockResolvedValueOnce([]);
    t.rows.push({
      id: 5,
      hash: 'h',
      message_id: 1,
      user_id: 'me',
      reaction: '👍',
      created_at: new Date(),
      updated_at: new Date(),
    });
    const r = await react(t.svc, '👍', true);
    expect(r.reaction).toBe('👍');
    expect(t.mine()).toEqual(['👍']);
  });

  it('remove one emoji with ?reaction=, or all without it (as before)', async () => {
    const t = make();
    for (const e of ['👍', '😂', '🔥']) await react(t.svc, e, true);
    await t.svc.removeReaction('me', 'c', 'm1', '😂');
    expect(t.mine()).toEqual(['👍', '🔥']);
    expect(t.events.broadcastToConversation.mock.calls.at(-1)?.[3]).toEqual({
      conversation_hash: 'c',
      message_hash: 'm1',
      user_id: 'me',
      reaction: '😂',
    });
    // nothing removed: no event
    const n = t.events.broadcastToConversation.mock.calls.length;
    await t.svc.removeReaction('me', 'c', 'm1', '😂');
    expect(t.events.broadcastToConversation.mock.calls.length).toBe(n);
    await t.svc.removeReaction('me', 'c', 'm1');
    expect(t.mine()).toEqual([]);
    expect(
      t.events.broadcastToConversation.mock.calls.at(-1)?.[3],
    ).toMatchObject({
      reaction: null,
    });
  });

  it('a deleted message takes no reaction', async () => {
    const t = make();
    t.prisma.messages.findUnique.mockResolvedValueOnce({
      ...message,
      deleted_at: new Date() as never,
    });
    expect((await codeOf(react(t.svc, '👍', true)))[0]).toBe(400);
  });

  it('input bounds: reaction 1-32 chars, add boolean; ?reaction bounded; ?for is me|everyone', async () => {
    await expect(
      validateDto(ReactToMessageDto, { reaction: '👍', add: true }),
    ).resolves.toBeTruthy();
    await expect(
      validateDto(ReactToMessageDto, { reaction: '👍' }),
    ).resolves.toBeTruthy();
    await expect(
      validateDto(ReactToMessageDto, { reaction: '👍', add: 'yes' }),
    ).rejects.toThrow();
    await expect(
      validateDto(ReactToMessageDto, { reaction: 'x'.repeat(33) }),
    ).rejects.toThrow();
    await expect(validateDto(RemoveReactionQueryDto, {})).resolves.toBeTruthy();
    await expect(
      validateDto(RemoveReactionQueryDto, { reaction: 'x'.repeat(33) }),
    ).rejects.toThrow();
    await expect(
      validateDto(RemoveReactionQueryDto, { reaction: '' }),
    ).rejects.toThrow();
    await expect(
      validateDto(DeleteMessageQueryDto, { for: 'me' }),
    ).resolves.toBeTruthy();
    await expect(validateDto(DeleteMessageQueryDto, {})).resolves.toBeTruthy();
    await expect(
      validateDto(DeleteMessageQueryDto, { for: 'all' }),
    ).rejects.toThrow();
  });
});

describe('B7 delete for me', () => {
  it('hides for me only, once; my other devices hear message:hidden in my own room', async () => {
    const t = make();
    await t.svc.hideMessage('me', 'c', 'm1');
    await t.svc.hideMessage('me', 'c', 'm1');
    expect(t.hides).toEqual([{ message_id: 1, user_id: 'me' }]);
    expect(t.events.notifyUser).toHaveBeenCalledTimes(1);
    expect(t.events.notifyUser).toHaveBeenCalledWith('me', 'message:hidden', {
      conversation_hash: 'c',
      message_hash: 'm1',
    });
    // nothing goes to the conversation
    expect(t.events.broadcastToConversation).not.toHaveBeenCalled();
  });

  it("anyone's message may be hidden (not only my own), and only by a member", async () => {
    const t = make();
    await t.svc.hideMessage('me', 'c', 'm1'); // sender is "other"
    expect(t.hides).toHaveLength(1);
    t.assertMembership.mockRejectedValueOnce(new HttpException('no', 403));
    await expect(t.svc.hideMessage('stranger', 'c', 'm1')).rejects.toThrow();
    expect(t.hides).toHaveLength(1);
  });

  it('a message of another conversation is 404, nothing hidden', async () => {
    const t = make();
    t.prisma.messages.findUnique.mockResolvedValueOnce({
      ...message,
      conversation_id: 8,
    });
    expect((await codeOf(t.svc.hideMessage('me', 'c', 'm1')))[0]).toBe(404);
    expect(t.hides).toHaveLength(0);
  });

  it('lists, search and pinned leave out what I hid', async () => {
    const t = make();
    await t.svc.listMessages('me', 'c', { limit: 5 });
    expect(t.findMany.mock.calls[0][0].where).toMatchObject(notHiddenFor('me'));
    await t.svc.listPinnedMessages('me', 'c');
    expect(t.findMany.mock.calls[1][0].where).toMatchObject(notHiddenFor('me'));
    await t.svc.searchInConversation('me', 'c', { q: 'x' });
    expect(t.findMany.mock.calls[2][0].where).toMatchObject(notHiddenFor('me'));
    expect(notHiddenFor('me')).toEqual({ hides: { none: { user_id: 'me' } } });
  });
});

describe('sec P3 #8 reactions: the cap under a lock, a rate limit', () => {
  beforeEach(() => chatRateLimiter.reset());

  it('an add counts and writes inside one transaction holding the message row lock', async () => {
    const t = make();
    await react(t.svc, '👍', true);
    const lock = (t.prisma.$queryRaw as jest.Mock).mock.calls[0] as any[];
    expect((lock[0] as string[]).join('?')).toMatch(
      /SELECT id FROM messages WHERE id = \? FOR UPDATE/,
    );
    expect(lock[1]).toBe(1);
    expect(t.prisma.$transaction).toHaveBeenCalledWith(expect.any(Function));
  });

  it('adds and removes spend the react budget; past it 429 and nothing changes', async () => {
    const t = make();
    for (let i = 0; i < RATE_DEFAULTS.react.limit - 1; i++)
      chatRateLimiter.assert('react', 'me');
    await react(t.svc, '👍', true);
    expect((await codeOf(react(t.svc, '😂', true)))[0]).toBe(429);
    expect(t.mine()).toEqual(['👍']);
    await expect(t.svc.removeReaction('me', 'c', 'm1')).rejects.toThrow();
    expect(t.mine()).toEqual(['👍']);
  });
});
