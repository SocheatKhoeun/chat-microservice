/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return, @typescript-eslint/require-await */
import { HttpException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  ClearConversationDto,
  ConversationClearService,
} from './conversation-clear.service';
import { ConversationsService, shownInList } from './conversations.service';
import {
  RATE_DEFAULTS,
  chatRateLimiter,
} from '../../common/services/rate-limit/rate-limit';

// chat-inbox-paging-last-message: a list bucket is read first as ids (select), then as items (include);
// the marked-unread lookup of the unread counts is neither
const listIds = (a: any) =>
  !!a.select?.conversation_id &&
  !(a.where?.marked_unread_at && 'not' in a.where.marked_unread_at);

const mem = (id: number, user_id: string, left_at: Date | null = null) => ({
  id,
  user_id,
  left_at,
});

function make(
  opts: {
    type?: 'direct' | 'group';
    members?: ReturnType<typeof mem>[];
    maxId?: number | null;
    hidden?: number[];
    member?: boolean;
  } = {},
) {
  const conversation = {
    id: 7,
    hash: 'c',
    type: opts.type ?? 'direct',
    members: opts.members ?? [mem(1, 'me'), mem(2, 'peer')],
  };
  const raw: { sql: string; values: unknown[] }[] = [];
  const hidden = [...(opts.hidden ?? [3, 0])];
  const prisma = {
    messages: {
      aggregate: jest.fn(async () => ({
        _max: { id: opts.maxId === undefined ? 40 : opts.maxId },
      })),
    },
    $executeRaw: jest.fn(
      (strings: TemplateStringsArray, ...values: unknown[]) => {
        raw.push({
          sql: strings.join('?').replace(/\s+/g, ' ').trim(),
          values,
        });
        return hidden.shift() ?? 0;
      },
    ),
    conversation_members: {
      updateMany: jest.fn((args: any) => ({ op: 'members', args })),
    },
    conversation_clears: { create: jest.fn(async () => ({})) },
    $transaction: jest.fn(async (ops: unknown[]) => ops),
  };
  const events = {
    notifyUser: jest.fn(),
    safeBroadcast: (f: () => void) => f(),
  };
  const assertMembership = jest.fn(async () => {
    if (opts.member === false) throw new HttpException('not a member', 403);
    return conversation;
  });
  const svc = new ConversationClearService(
    prisma as never,
    { assertMembership } as never,
    events as never,
  );
  return { svc, prisma, events, raw, assertMembership };
}

const status = async (p: Promise<unknown>) => {
  const e = await p.then(
    () => null,
    (x: unknown) => x,
  );
  if (!(e instanceof HttpException)) throw new Error('not an HttpException');
  return e.getStatus();
};

beforeEach(() => chatRateLimiter.reset());

describe('P3h E3 clear history', () => {
  it('for me: hides every message up to the newest for me only, by an INSERT … SELECT into message_hides (UTC), nothing deleted', async () => {
    const t = make();
    const r = await t.svc.run('me', 'c', 'clear');
    expect(t.raw).toHaveLength(1);
    expect(t.raw[0].sql).toBe(
      'INSERT IGNORE INTO message_hides (message_id, user_id, created_at) SELECT id, ?, UTC_TIMESTAMP(3) FROM messages WHERE conversation_id = ? AND id <= ?',
    );
    expect(t.raw[0].values).toEqual(['me', 7, 40]);
    expect(t.prisma.conversation_members.updateMany).toHaveBeenCalledWith({
      where: { id: { in: [1] } },
      data: { marked_unread_at: null },
    });
    // a clear keeps the chat in my list (a delete before is undone for me only)
    expect(t.prisma.conversation_members.updateMany).toHaveBeenCalledWith({
      where: { conversation_id: 7, user_id: 'me', hidden_at: { not: null } },
      data: { hidden_at: null },
    });
    expect(r).toEqual({
      conversation_hash: 'c',
      action: 'clear',
      scope: 'me',
      up_to_message_id: 40,
      hidden_count: 3,
    });
    // no delete of any kind is ever called
    expect(Object.keys(t.prisma.conversation_members)).toEqual(['updateMany']);
  });

  it('writes one audit row: who, what, scope, up to which message, how many (no content)', async () => {
    const t = make({ hidden: [3, 5] });
    await t.svc.run('me', 'c', 'clear', 'both');
    expect(t.prisma.conversation_clears.create).toHaveBeenCalledWith({
      data: {
        conversation_id: 7,
        actor_id: 'me',
        action: 'clear',
        scope: 'both',
        up_to_message_id: 40,
        hidden_count: 8,
      },
    });
  });

  it('for both (direct): both members, each told by conversation:cleared', async () => {
    const t = make();
    await t.svc.run('me', 'c', 'clear', 'both');
    expect(t.raw.map((x) => x.values[0])).toEqual(['me', 'peer']);
    const told = t.events.notifyUser.mock.calls.map((c) => [c[0], c[1]]);
    expect(told).toEqual([
      ['me', 'conversation:cleared'],
      ['peer', 'conversation:cleared'],
    ]);
    expect(t.events.notifyUser.mock.calls[1][2]).toEqual({
      conversation_hash: 'c',
      action: 'clear',
      scope: 'both',
      up_to_message_id: 40,
      by_user_id: 'me',
    });
  });

  it('for me in a group: only me (a member who left is never touched)', async () => {
    const t = make({
      type: 'group',
      members: [mem(1, 'me'), mem(2, 'peer'), mem(3, 'gone', new Date())],
    });
    await t.svc.run('me', 'c', 'clear');
    expect(t.raw.map((x) => x.values[0])).toEqual(['me']);
    expect(t.events.notifyUser).toHaveBeenCalledTimes(1);
  });

  it('"both" in a group is 400 and changes nothing', async () => {
    const t = make({ type: 'group' });
    expect(await status(t.svc.run('me', 'c', 'clear', 'both'))).toBe(400);
    expect(t.prisma.$transaction).not.toHaveBeenCalled();
    expect(t.prisma.conversation_clears.create).not.toHaveBeenCalled();
  });

  it('an empty chat: up to 0, nothing hidden', async () => {
    const t = make({ maxId: null, hidden: [0] });
    const r = await t.svc.run('me', 'c', 'clear');
    expect(t.raw[0].values).toEqual(['me', 7, 0]);
    expect(r.up_to_message_id).toBe(0);
    expect(r.hidden_count).toBe(0);
  });

  it('a non-member is refused before anything is read', async () => {
    const t = make({ member: false });
    expect(await status(t.svc.run('x', 'c', 'clear'))).toBe(403);
    expect(t.prisma.messages.aggregate).not.toHaveBeenCalled();
  });

  it('rate limited (clear budget)', async () => {
    const t = make();
    for (let i = 0; i < RATE_DEFAULTS.clear.limit; i++)
      await t.svc.run('me', 'c', 'clear');
    expect(await status(t.svc.run('me', 'c', 'clear'))).toBe(429);
  });
});

describe('P3h E3 delete chat', () => {
  it('for me (direct): hides history and takes the chat out of my list, unpinned and unmarked', async () => {
    const t = make();
    const r = await t.svc.run('me', 'c', 'delete');
    const call = t.prisma.conversation_members.updateMany.mock.calls[0][0];
    expect(call.where).toEqual({ id: { in: [1] } });
    expect(call.data).toMatchObject({
      is_pinned: false,
      pinned_at: null,
      marked_unread_at: null,
    });
    expect(call.data.hidden_at).toBeInstanceOf(Date);
    expect(t.prisma.conversation_members.updateMany).toHaveBeenCalledTimes(1);
    expect(r.action).toBe('delete');
  });

  it('for both: both rows hidden', async () => {
    const t = make();
    await t.svc.run('me', 'c', 'delete', 'both');
    expect(
      t.prisma.conversation_members.updateMany.mock.calls[0][0].where,
    ).toEqual({ id: { in: [1, 2] } });
  });

  it('a group cannot be deleted (leave it instead): 400', async () => {
    const t = make({ type: 'group' });
    expect(await status(t.svc.run('me', 'c', 'delete'))).toBe(400);
    expect(t.prisma.$transaction).not.toHaveBeenCalled();
  });

  it('body: "for" is me or both, nothing else', async () => {
    const errs = async (v: unknown) =>
      (await validate(plainToInstance(ClearConversationDto, { for: v }))).map(
        (e) => e.property,
      );
    expect(await errs('me')).toEqual([]);
    expect(await errs('both')).toEqual([]);
    expect(await errs(undefined)).toEqual([]);
    expect(await errs('everyone')).toEqual(['for']);
  });
});

describe('P3h E3 deleted chats leave the list and come back with a new message', () => {
  const conv = () => {
    const findMany = jest.fn(async () => []);
    const updateMany = jest.fn(async () => ({ count: 1 }));
    const prisma = {
      conversation_members: {
        findMany,
        updateMany,
        count: jest.fn(async () => 0),
      },
      messages: { groupBy: jest.fn(async () => []) },
      message_mentions: { groupBy: jest.fn(async () => []) },
      $transaction: (fn: (db: unknown) => unknown): unknown => fn(prisma),
    };
    const svc = new ConversationsService(
      prisma as never,
      { getFileBaseUrl: jest.fn().mockResolvedValue('') } as never,
      {} as never,
      {} as never,
    );
    return { svc, findMany, updateMany };
  };

  it('shownInList: not deleted, or holding a message not hidden for me (newer than the delete)', () => {
    expect(shownInList('me')).toEqual({
      AND: [
        {
          OR: [
            { hidden_at: null },
            {
              conversation: {
                messages: { some: { hides: { none: { user_id: 'me' } } } },
              },
            },
          ],
        },
      ],
    });
  });

  it('the main list and the unread list both use it', async () => {
    const t = conv();
    await t.svc.listConversations('me', {});
    await t.svc.listUnreadConversations('me', {});
    const wheres = (t.findMany.mock.calls as any[])
      .filter((c) => c[0].include || listIds(c[0]))
      .map((c) => c[0].where);
    expect(wheres.length).toBeGreaterThanOrEqual(3);
    for (const w of wheres) expect(w).toMatchObject(shownInList('me'));
  });
});
