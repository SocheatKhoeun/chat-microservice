/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument, @typescript-eslint/require-await */
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  ConversationsService,
  unreadMembership,
} from './conversations.service';
import {
  ConversationListItemDto,
  UpdateConversationSettingsDto,
} from './conversations.model';
import { MessagesService } from '../messages/messages.service';

// chat-inbox-paging-last-message: a list bucket is read first as ids (select), then as items (include);
// the marked-unread lookup of the unread counts is neither
const listIds = (a: any) =>
  !!a.select?.conversation_id &&
  !(a.where?.marked_unread_at && 'not' in a.where.marked_unread_at);

const T0 = new Date('2026-12-01T00:00:00Z');

const member = (over: Record<string, unknown> = {}) => ({
  id: 11,
  conversation_id: 7,
  user_id: 'me',
  left_at: null,
  is_muted: false,
  is_archived: false,
  is_pinned: false,
  pinned_at: null,
  is_mentions_muted: false,
  marked_unread_at: null as Date | null,
  ...over,
});

function make(
  opts: {
    me?: ReturnType<typeof member>;
    marked?: number[];
    grouped?: [number, number][];
    updatedCount?: number;
  } = {},
) {
  const me = opts.me ?? member();
  const other = member({ id: 12, user_id: 'peer', marked_unread_at: T0 });
  const conversation = {
    id: 7,
    hash: 'c',
    type: 'group',
    members: [me, other],
  };
  const prisma = {
    conversations: { findUnique: jest.fn(async () => conversation) },
    conversation_members: {
      update: jest.fn(async ({ data }: any) => ({ ...me, ...data })),
      updateMany: jest.fn(async () => ({ count: opts.updatedCount ?? 1 })),
      findUnique: jest.fn(async () => ({ ...me, marked_unread_at: null })),
      findMany: jest.fn(async (args: any) =>
        args.where?.marked_unread_at
          ? (opts.marked ?? []).map((conversation_id) => ({ conversation_id }))
          : [],
      ),
      count: jest.fn(async () => 3),
    },
    messages: {
      groupBy: jest.fn(async () =>
        (opts.grouped ?? []).map(([conversation_id, n]) => ({
          conversation_id,
          _count: { _all: n },
        })),
      ),
    },
    $transaction: jest.fn((fn: (db: unknown) => unknown): unknown =>
      fn(prisma),
    ),
  };
  const events = {
    notifyUser: jest.fn(),
    safeBroadcast: (f: () => void) => f(),
  };
  const svc = new ConversationsService(
    prisma as never,
    { getFileBaseUrl: jest.fn().mockResolvedValue('http://s3') } as never,
    events as never,
    {} as never,
  );
  return { svc, prisma, events, conversation };
}

describe('P3g A8 mark as unread: the setting', () => {
  it('is_marked_unread true marks the chat for me only; the event to my devices says so', async () => {
    const t = make();
    const r = await t.svc.updateConversationSettings('me', 'c', {
      is_marked_unread: true,
    });
    const call = t.prisma.conversation_members.update.mock.calls[0][0];
    expect(call.where).toEqual({ id: 11 });
    expect(call.data.marked_unread_at).toBeInstanceOf(Date);
    expect(Object.keys(call.data)).toEqual(['marked_unread_at']);
    expect(r.is_marked_unread).toBe(true);
    expect(t.events.notifyUser).toHaveBeenCalledWith(
      'me',
      'conversation:settings_updated',
      expect.objectContaining({
        conversation_hash: 'c',
        is_marked_unread: true,
      }),
    );
  });

  it('marking again keeps the first time; false clears it; other settings leave it alone', async () => {
    const t = make({ me: member({ marked_unread_at: T0 }) });
    await t.svc.updateConversationSettings('me', 'c', {
      is_marked_unread: true,
    });
    expect(
      t.prisma.conversation_members.update.mock.calls[0][0].data
        .marked_unread_at,
    ).toBe(T0);
    const off = await t.svc.updateConversationSettings('me', 'c', {
      is_marked_unread: false,
    });
    expect(t.prisma.conversation_members.update.mock.calls[1][0].data).toEqual({
      marked_unread_at: null,
    });
    expect(off.is_marked_unread).toBe(false);
    await t.svc.updateConversationSettings('me', 'c', { is_muted: true });
    expect(t.prisma.conversation_members.update.mock.calls[2][0].data).toEqual({
      is_muted: true,
    });
  });

  it('only a boolean is accepted', async () => {
    const errs = async (v: unknown) =>
      (
        await validate(
          plainToInstance(UpdateConversationSettingsDto, {
            is_marked_unread: v,
          }),
        )
      ).map((e) => e.property);
    expect(await errs(true)).toEqual([]);
    expect(await errs(false)).toEqual([]);
    expect(await errs('yes')).toEqual(['is_marked_unread']);
    expect(await errs(1)).toEqual(['is_marked_unread']);
  });

  it('the list item shows is_marked_unread', () => {
    const base = {
      id: 7,
      hash: 'c',
      type: null,
      name: null,
      description: null,
      avatar_url: null,
      created_at: T0,
      updated_at: T0,
      sender_id: null,
      last_message: null,
      is_muted: false,
      is_archived: false,
      is_pinned: false,
      unread_count: 0,
    };
    expect(
      new ConversationListItemDto({ ...base, is_marked_unread: true }, '')
        .is_marked_unread,
    ).toBe(true);
    expect(new ConversationListItemDto(base, '').is_marked_unread).toBe(false);
  });
});

describe('P3g A8 mark as unread: counts as unread', () => {
  it('unreadMembership = marked by hand OR a message from someone else I have not read (not hidden, live topic)', () => {
    expect(unreadMembership('me')).toEqual({
      OR: [
        { marked_unread_at: { not: null } },
        {
          conversation: {
            messages: {
              some: {
                sender_id: { not: 'me' },
                reads: { none: { user_id: 'me' } },
                hides: { none: { user_id: 'me' } },
                // T4: an expired message is not unread
                erased_at: null,
                OR: [{ topic_id: null }, { topic: { status: 1 } }],
              },
            },
          },
        },
      ],
    });
  });

  it('unreadCountsByConversation: a marked chat with nothing unread is in the map with 0; real counts stay', async () => {
    const t = make({
      marked: [8, 9],
      grouped: [
        [9, 4],
        [10, 2],
      ],
    });
    const m = await t.svc.unreadCountsByConversation('me', [8, 9, 10, 11]);
    expect([...m.entries()].sort()).toEqual(
      [
        [10, 2],
        [8, 0],
        [9, 4],
      ].sort(),
    );
    expect(m.has(11)).toBe(false);
    const q = (
      t.prisma.conversation_members.findMany.mock.calls as any[]
    )[0][0];
    expect(q.where).toEqual({
      user_id: 'me',
      left_at: null,
      conversation_id: { in: [8, 9, 10, 11] },
      marked_unread_at: { not: null },
    });
  });

  it('the badge count and the unread list both use unreadMembership', async () => {
    const t = make();
    const findMany = t.prisma.conversation_members.findMany;
    await t.svc.listUnreadConversations('me', {});
    const listWhere = (findMany.mock.calls as any[]).find(
      (c: any) => c[0].include,
    )?.[0].where;
    expect(listWhere).toMatchObject({
      user_id: 'me',
      left_at: null,
      ...unreadMembership('me'),
    });
    expect(
      (t.prisma.conversation_members.count.mock.calls as any[])[0][0].where,
    ).toMatchObject({
      user_id: 'me',
      left_at: null,
      is_archived: false,
      ...unreadMembership('me'),
    });
  });

  it('the main list puts a marked chat with the unread ones, never in "the rest"', async () => {
    const t = make();
    await t.svc.listConversations('me', {});
    const wheres = (t.prisma.conversation_members.findMany.mock.calls as any[])
      .filter((c: any) => c[0].include || listIds(c[0]))
      .map((c: any) => c[0].where);
    const unreadBucket = wheres.find((w: any) => w.OR);
    expect(unreadBucket.OR[0]).toEqual({ marked_unread_at: { not: null } });
    const rest = wheres.find((w: any) => w.conversation?.messages?.none);
    expect(rest.marked_unread_at).toBeNull();
  });
});

describe('P3g A8 mark as unread: reading clears it', () => {
  it('clearMarkedUnread: not marked = no write, no event', async () => {
    const t = make();
    await t.svc.clearMarkedUnread('me', t.conversation);
    expect(t.prisma.conversation_members.updateMany).not.toHaveBeenCalled();
    expect(t.events.notifyUser).not.toHaveBeenCalled();
  });

  it('marked: clears only my row and tells my devices; the peer’s own mark stays', async () => {
    const t = make({ me: member({ marked_unread_at: T0 }) });
    await t.svc.clearMarkedUnread('me', t.conversation);
    expect(t.prisma.conversation_members.updateMany).toHaveBeenCalledWith({
      where: { id: 11, marked_unread_at: { not: null } },
      data: { marked_unread_at: null },
    });
    expect(t.events.notifyUser).toHaveBeenCalledWith(
      'me',
      'conversation:settings_updated',
      expect.objectContaining({ is_marked_unread: false }),
    );
  });

  it('a race (another device cleared it first) sends no second event', async () => {
    const t = make({ me: member({ marked_unread_at: T0 }), updatedCount: 0 });
    await t.svc.clearMarkedUnread('me', t.conversation);
    expect(t.events.notifyUser).not.toHaveBeenCalled();
  });

  it('markConversationRead (REST, socket, folder "read all") calls it with the conversation', async () => {
    const conversation = { id: 7, hash: 'c', type: 'group', members: [] };
    const clearMarkedUnread = jest.fn(async () => undefined);
    const svc = new MessagesService(
      {
        messages: { findMany: jest.fn(async () => []) },
        message_mentions: { updateMany: jest.fn(async () => ({ count: 0 })) },
      } as never,
      {} as never,
      {
        assertMembership: jest.fn(async () => conversation),
        clearMarkedUnread,
      } as never,
      {
        notifyUsers: jest.fn(),
        broadcastToConversation: jest.fn(),
        safeBroadcast: (f: () => void) => f(),
      } as never,
      {} as never,
      { send: jest.fn() } as never,
    );
    await svc.markConversationRead('me', 'c');
    expect(clearMarkedUnread).toHaveBeenCalledWith('me', conversation);
  });
});
