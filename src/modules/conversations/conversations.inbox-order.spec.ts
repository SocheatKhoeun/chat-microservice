// chat-inbox-paging-last-message (CEO Yes 2026-12-05): the inbox lists pinned → unread → the rest by last activity
// (the newest message, else the chat's creation), newest first, with the cursor still a conversation id.
import { ConversationsService } from './conversations.service';
import { shownInList } from './conversations.service';

const T = (min: number) => new Date(Date.UTC(2026, 11, 5, 0, min));

/** members: the user's conversation ids per bucket; at: last activity per conversation id. */
function make(
  at: Record<number, Date>,
  buckets: { unread?: number[]; rest?: number[]; pinned?: number[] },
  opts: { snapshotOnly?: boolean; empty?: number[] } = {},
) {
  const queries: string[] = [];
  const findMany = jest.fn(async (args: any) => {
    const w = args.where ?? {};
    const pick = (): number[] => {
      if (w.is_pinned === true) return buckets.pinned ?? [];
      if (w.OR) return buckets.unread ?? [];
      return buckets.rest ?? [];
    };
    if (w.marked_unread_at?.not === null) return [];
    if (args.select?.user_id)
      return (w.conversation_id.in as number[]).flatMap((conversation_id) => [
        { conversation_id, user_id: `later-${conversation_id}` },
        { conversation_id, user_id: `peer-${conversation_id}` },
      ]);
    if (args.select?.conversation_id)
      return pick().map((conversation_id) => ({ conversation_id }));
    const ids: number[] = w.conversation_id?.in ?? pick();
    // the items query returns conversation id desc: the service must put them back in activity order
    return [...ids]
      .sort((a, b) => b - a)
      .map((id) => ({
        conversation_id: id,
        is_muted: false,
        is_archived: false,
        is_pinned: w.is_pinned === true,
        marked_unread_at: null,
        conversation: {
          id,
          hash: `h${id}`,
          type: 'direct',
          members: [],
          messages: [],
          created_at: T(0),
          updated_at: T(0),
        },
      }));
  });
  const queryRaw = jest.fn(
    async (strings: TemplateStringsArray, ...values: any[]) => {
      queries.push(strings.join('?'));
      // the newest message of chat n is 100 + n
      if (strings.join('').includes('last_id'))
        return (values[1].values as number[]).map((id) => ({
          last_id: opts.empty?.includes(id) ? null : BigInt(100 + id),
        }));
      const ids: number[] = values[0].values;
      return ids.map((id) => ({ id: BigInt(id), at: at[id] ?? T(0) }));
    },
  );
  const messageRows = jest.fn(async (args: any) =>
    (args.where.id.in as number[]).map((id) => ({
      id,
      hash: `m${id}`,
      conversation_id: id - 100,
      sender_id: 'peer',
      type: 'text',
      attachments: [],
      reactions: [],
      created_at: T(0),
      updated_at: T(0),
    })),
  );
  const db = {
    conversation_members: { findMany, count: jest.fn(async () => 0) },
    messages: { groupBy: jest.fn(async () => []), findMany: messageRows },
    message_mentions: { groupBy: jest.fn(async () => []) },
    $queryRaw: queryRaw,
  };
  const $transaction = jest.fn(
    (fn: (tx: unknown) => unknown, _options?: unknown) => fn(db),
  );
  // opts.snapshotOnly: a list read outside its transaction finds no table and fails
  const prisma = opts.snapshotOnly ? { $transaction } : { ...db, $transaction };
  const getFileBaseUrl = jest.fn().mockResolvedValue('');
  const svc = new ConversationsService(
    prisma as never,
    {
      getS3PublicUrl: jest.fn().mockResolvedValue(''),
      getFileBaseUrl,
    } as never,
    {} as never,
    {} as never,
  );
  return {
    svc,
    findMany,
    queryRaw,
    queries,
    $transaction,
    getFileBaseUrl,
    messageRows,
  };
}

describe('chat-inbox-paging-last-message: conversationIdsByLastActivity', () => {
  // 120 chats: conversation 1 (the oldest) gets a new message now; the rest are as old as their id
  const at: Record<number, Date> = {};
  for (let id = 1; id <= 120; id++) at[id] = T(id);
  at[1] = T(10_000);
  const all = Array.from({ length: 120 }, (_, i) => i + 1);

  it('newest activity first: an old direct chat with a new message is at the top', async () => {
    const t = make(at, { rest: all });
    const ids = await t.svc.conversationIdsByLastActivity(
      'me',
      {},
      undefined,
      50,
    );
    expect(ids).toHaveLength(50);
    expect(ids[0]).toBe(1);
    expect(ids.slice(1, 4)).toEqual([120, 119, 118]);
  });

  it('the cursor (a conversation id) pages after its place: no repeat, no gap, ends empty', async () => {
    const t = make(at, { rest: all });
    const seen: number[] = [];
    let cursor: number | undefined;
    for (let page = 0; page < 5; page++) {
      const ids = await t.svc.conversationIdsByLastActivity(
        'me',
        {},
        cursor,
        50,
      );
      seen.push(...ids);
      if (ids.length < 50) break;
      cursor = ids[ids.length - 1];
    }
    expect(seen).toHaveLength(120);
    expect(new Set(seen).size).toBe(120);
    expect(seen[0]).toBe(1);
    expect(seen[119]).toBe(2);
  });

  it('a cursor no longer in the bucket (it became unread) still marks the place', async () => {
    const t = make(at, { rest: all.filter((id) => id !== 100) });
    const ids = await t.svc.conversationIdsByLastActivity('me', {}, 100, 3);
    expect(ids).toEqual([99, 98, 97]);
    expect(t.queryRaw.mock.calls[0][1].values).toContain(100);
  });

  it('a chat with no message goes by its creation; ties: the newer id first', async () => {
    const t = make({ 5: T(3), 6: T(3), 7: T(9) }, { rest: [5, 6, 7] });
    expect(await t.svc.conversationIdsByLastActivity('me', {})).toEqual([
      7, 6, 5,
    ]);
    expect(t.queries[0]).toMatch(/COALESCE\(lm\.created_at, c\.created_at\)/);
    expect(t.queries[0]).toMatch(
      /SELECT MAX\(m\.id\) FROM messages m WHERE m\.conversation_id = c\.id/,
    );
  });

  it('only the user’s own active, shown memberships; nothing to list = no SQL', async () => {
    const t = make({}, { rest: [] });
    expect(
      await t.svc.conversationIdsByLastActivity('me', { is_archived: false }),
    ).toEqual([]);
    expect(t.queryRaw).not.toHaveBeenCalled();
    expect(t.findMany.mock.calls[0][0].where).toMatchObject({
      is_archived: false,
      user_id: 'me',
      left_at: null,
      ...shownInList('me'),
    });
  });
});

describe('chat-inbox-paging-last-message: listConversations', () => {
  it('page 1: pinned, then unread by activity, then the rest by activity; next_cursor = the last of the rest', async () => {
    const at: Record<number, Date> = {
      1: T(50),
      2: T(1),
      3: T(40),
      4: T(2),
      5: T(30),
      6: T(3),
    };
    const t = make(at, { pinned: [9], unread: [2, 3], rest: [1, 4, 5, 6] });
    const r = await t.svc.listConversations('me', { take: 3 });
    expect(r.data.map((c: any) => c.id)).toEqual([9, 3, 2, 1, 5, 6]);
    expect(r.next_cursor).toBe(6);
  });

  it('page 2 (cursor): only the rest after the cursor, by activity; a short page ends the list', async () => {
    const at: Record<number, Date> = { 1: T(50), 4: T(2), 5: T(30), 6: T(3) };
    const t = make(at, { pinned: [9], unread: [2], rest: [1, 4, 5, 6] });
    const r = await t.svc.listConversations('me', { take: 3, cursor: 6 });
    expect(r.data.map((c: any) => c.id)).toEqual([4]);
    expect(r.next_cursor).toBeNull();
  });
});

describe('chat-list-join-gap: one snapshot per list', () => {
  const lists: [
    string,
    (t: ReturnType<typeof make>) => Promise<{ data: unknown[] }>,
  ][] = [
    ['listConversations', (t) => t.svc.listConversations('me', { take: 3 })],
    [
      'listUnreadConversations',
      (t) => t.svc.listUnreadConversations('me', { take: 3 }),
    ],
    [
      'listConversationsWithPins',
      (t) =>
        t.svc.listConversationsWithPins(
          'me',
          { pinned: [9], unpinned: [1, 2] },
          { take: 3 },
        ),
    ],
  ];

  it.each(lists)(
    '%s: every query runs in one repeatable read transaction, and the settings are read before it',
    async (_name, run) => {
      const t = make(
        { 1: T(1), 2: T(2) },
        { pinned: [9], unread: [2], rest: [1] },
        { snapshotOnly: true },
      );
      const r = await run(t);
      expect(r.data.length).toBeGreaterThan(0);
      expect(t.$transaction).toHaveBeenCalledTimes(1);
      // chat-list-slow: the heavy read (members, last messages) once a list, not once a group
      expect(
        t.findMany.mock.calls.filter(([a]) => 'include' in a),
      ).toHaveLength(1);
      // longer than Prisma's 2 s and 5 s: a busy server answers late, not with an error
      expect(t.$transaction.mock.calls[0][1]).toEqual({
        isolationLevel: 'RepeatableRead',
        maxWait: 10_000,
        timeout: 30_000,
      });
      // inside, it would wait for a second connection while it holds the first
      expect(t.getFileBaseUrl).toHaveBeenCalledTimes(1);
      expect(t.getFileBaseUrl.mock.invocationCallOrder[0]).toBeLessThan(
        t.$transaction.mock.invocationCallOrder[0],
      );
    },
  );
});

describe('chat-list-slow: only the last message of each chat is read', () => {
  it('one read by id for the whole list; an empty chat has none; a direct chat names the other person', async () => {
    const t = make(
      { 1: T(1), 2: T(2) },
      { pinned: [9], unread: [2], rest: [1] },
      { empty: [2] },
    );
    const r = await t.svc.listConversations('me', { take: 3 });
    expect(t.messageRows).toHaveBeenCalledTimes(1);
    expect(t.messageRows.mock.calls[0][0].where.id.in.sort()).toEqual([
      101, 109,
    ]);
    expect(
      r.data.map((c) => [c.id, c.last_message?.id ?? null, c.sender_id]),
    ).toEqual([
      [9, 109, 'peer-9'],
      [2, null, 'peer-2'],
      [1, 101, 'peer-1'],
    ]);
    // neither the messages nor the members of a chat are read through the chat itself
    for (const [a] of t.findMany.mock.calls)
      expect(a.include ?? { conversation: true }).toEqual({
        conversation: true,
      });
  });

  it('the last message is not one that expired, that I hid, or of a deleted topic', async () => {
    const t = make({ 1: T(1) }, { rest: [1] });
    await t.svc.listConversations('me', {});
    const sql = t.queries
      .find((q) => q.includes('last_id'))!
      .replace(/\s+/g, ' ');
    for (const part of [
      'm.erased_at IS NULL',
      'm.topic_id IS NULL OR EXISTS ( SELECT 1 FROM conversation_topics t WHERE t.id = m.topic_id AND t.status = 1)',
      'NOT EXISTS ( SELECT 1 FROM message_hides h WHERE h.message_id = m.id AND h.user_id = ?)',
      'ORDER BY m.id DESC LIMIT 1',
    ])
      expect(sql).toContain(part);
  });
});
