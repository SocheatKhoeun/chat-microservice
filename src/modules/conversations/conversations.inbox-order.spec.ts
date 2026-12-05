// chat-inbox-paging-last-message (CEO Yes 2026-12-05): the inbox lists pinned → unread → the rest by last activity
// (the newest message, else the chat's creation), newest first, with the cursor still a conversation id.
import { ConversationsService } from './conversations.service';
import { shownInList } from './conversations.service';

const T = (min: number) => new Date(Date.UTC(2026, 11, 5, 0, min));

/** members: the user's conversation ids per bucket; at: last activity per conversation id. */
function make(
  at: Record<number, Date>,
  buckets: { unread?: number[]; rest?: number[]; pinned?: number[] },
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
      const ids: number[] = values[0].values;
      return ids.map((id) => ({ id: BigInt(id), at: at[id] ?? T(0) }));
    },
  );
  const prisma = {
    conversation_members: { findMany, count: jest.fn(async () => 0) },
    messages: { groupBy: jest.fn(async () => []) },
    message_mentions: { groupBy: jest.fn(async () => []) },
    $queryRaw: queryRaw,
  };
  const svc = new ConversationsService(
    prisma as never,
    {
      getS3PublicUrl: jest.fn().mockResolvedValue(''),
      getFileBaseUrl: jest.fn().mockResolvedValue(''),
    } as never,
    {} as never,
    {} as never,
  );
  return { svc, findMany, queryRaw, queries };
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
