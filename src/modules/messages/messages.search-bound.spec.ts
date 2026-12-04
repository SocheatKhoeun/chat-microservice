import { HttpException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  MessagesService,
  SEARCH_LIMIT_MAX,
  SEARCH_SCAN_MAX,
} from './messages.service';
import { SearchMessagesQueryDto } from './messages.model';
import { ConversationsService } from '../conversations/conversations.service';
import { ChatGateway } from '../chat/chat.gateway';
import { encryptMessageContent } from '../../common/utils/message-crypto.util';
import {
  RATE_DEFAULTS,
  RATE_LIMITED_MESSAGE,
  chatRateLimiter,
} from '../../common/services/rate-limit/rate-limit';

/** Newest first: ids n..1, text from `text(id)`. */
const rows = (n: number, text: (id: number) => string) =>
  Array.from({ length: n }, (_, i) => {
    const id = n - i;
    return { id, ...encryptMessageContent(text(id)) };
  });

const full = (id: number) => ({
  id,
  hash: `m${id}`,
  conversation_id: 7,
  sender_id: 'me',
  type: 'text',
  message_conent: null,
  message_key: null,
  topic_id: null,
  attachments: [],
  reactions: [],
  reads: [],
  deliveries: [],
  mentions: [],
  replied_message: null,
  deleted_at: null,
  created_at: new Date(),
  updated_at: new Date(),
});

function make(candidates: ReturnType<typeof rows>, memberOf = [7, 9]) {
  const scan = jest.fn(async (args: any) => {
    if (args.select) {
      const lt = args.where.id?.lt ?? Infinity;
      return candidates.filter((c) => c.id < lt).slice(0, args.take);
    }
    return args.where.id.in.map(full);
  });
  const members = jest.fn(async () =>
    memberOf.map((conversation_id) => ({ conversation_id })),
  );
  const assertMembership = jest
    .fn()
    .mockResolvedValue({ id: 7, hash: 'c', type: 'group', members: [] });
  const svc = new MessagesService(
    {
      messages: { findMany: scan },
      conversation_members: { findMany: members },
    } as never,
    { getFileBaseUrl: jest.fn().mockResolvedValue('http://s3') } as never,
    { assertMembership, assertNotPendingRequester: jest.fn() } as never,
    { notifyUsers: jest.fn(), safeBroadcast: (f: () => void) => f() } as never,
    { assertNotBlocked: jest.fn() } as never,
    { send: jest.fn() } as never,
  );
  return { svc, scan, members, assertMembership };
}

const q = (over: Partial<SearchMessagesQueryDto> = {}) =>
  ({ q: 'apple', ...over }) as SearchMessagesQueryDto;

const status = async (p: Promise<unknown>) => {
  const e = await p.then(
    () => null,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(HttpException);
  return (e as HttpException).getStatus();
};

beforeEach(() => chatRateLimiter.reset());

describe('P0 search bound', () => {
  it('scans at most SEARCH_SCAN_MAX rows per call and stops once `limit` matches are found', async () => {
    const { svc, scan } = make(
      rows(3000, (id) => (id % 2 ? 'Apple pie' : 'pear')),
    );
    const r = await svc.searchInConversation('me', 'c', q({ limit: 5 }));
    expect(scan.mock.calls[0][0].take).toBe(SEARCH_SCAN_MAX);
    expect(scan.mock.calls[0][0].orderBy).toEqual({ id: 'desc' });
    expect(r.data.map((m) => m.id)).toEqual([2999, 2997, 2995, 2993, 2991]);
    expect(r.next_cursor).toBe(2991);
  });

  it('a page cut by the scan cap still pages on: fewer than `limit` results and next_cursor past the scanned rows', async () => {
    // only ids 1..3 match; ids 3000..1001 are the first scan window
    const { svc } = make(rows(3000, (id) => (id <= 3 ? 'apple' : 'pear')));
    const first = await svc.searchInConversation('me', 'c', q());
    expect(first.data).toEqual([]);
    expect(first.next_cursor).toBe(3000 - SEARCH_SCAN_MAX + 1);
    const second = await svc.searchInConversation(
      'me',
      'c',
      q({ cursor: first.next_cursor! }),
    );
    expect(second.data.map((m) => m.id)).toEqual([3, 2, 1]);
    expect(second.next_cursor).toBeNull();
  });

  it('the end of the history gives next_cursor null; no second query when nothing matched', async () => {
    const { svc, scan } = make(rows(10, () => 'pear'));
    const r = await svc.searchInConversation('me', 'c', q());
    expect(r).toMatchObject({ data: [], next_cursor: null });
    expect(scan).toHaveBeenCalledTimes(1);
  });

  it('matches trimmed, case-insensitive text; limit is capped at SEARCH_LIMIT_MAX', async () => {
    const { svc } = make(rows(200, () => 'APPLE juice'));
    const r = await svc.searchInConversation(
      'me',
      'c',
      q({ q: '  apple ', limit: 99 }),
    );
    expect(r.data).toHaveLength(SEARCH_LIMIT_MAX);
  });

  it('in-conversation search checks membership first (404/403 come from assertMembership)', async () => {
    const { svc, assertMembership, scan } = make(rows(1, () => 'apple'));
    assertMembership.mockRejectedValueOnce(new HttpException('no', 403));
    expect(await status(svc.searchInConversation('me', 'c', q()))).toBe(403);
    expect(scan).not.toHaveBeenCalled();
  });

  it("all-conversations search is member-only: the scan is scoped to the caller's current conversation ids", async () => {
    const { svc, scan, members } = make(
      rows(3, () => 'apple'),
      [7, 9],
    );
    await svc.searchAllConversations('me', q());
    expect(members.mock.calls[0]).toEqual([
      {
        where: { user_id: 'me', left_at: null },
        select: { conversation_id: true },
      },
    ]);
    expect(scan.mock.calls[0][0].where.AND[0]).toEqual({
      conversation_id: { in: [7, 9] },
    });
  });

  it('a caller in no conversation gets an empty page without scanning messages', async () => {
    const { svc, scan } = make(
      rows(3, () => 'apple'),
      [],
    );
    expect(await svc.searchAllConversations('me', q())).toMatchObject({
      data: [],
      next_cursor: null,
    });
    expect(scan).not.toHaveBeenCalled();
  });
});

describe('P0 search query validation', () => {
  const errors = async (input: Record<string, unknown>) =>
    (await validate(plainToInstance(SearchMessagesQueryDto, input))).map(
      (e) => e.property,
    );

  it('q: 2-100 characters after trimming; limit 1-50; cursor >= 1', async () => {
    expect(await errors({ q: 'ab' })).toEqual([]);
    expect(await errors({ q: 'ក៏' })).toEqual([]);
    expect(await errors({ q: 'a' })).toEqual(['q']);
    expect(await errors({ q: '  a  ' })).toEqual(['q']);
    expect(await errors({ q: '   ' })).toEqual(['q']);
    expect(await errors({ q: 'x'.repeat(100) })).toEqual([]);
    expect(await errors({ q: 'x'.repeat(101) })).toEqual(['q']);
    expect(await errors({ q: 'ab', limit: '50' })).toEqual([]);
    expect(await errors({ q: 'ab', limit: '51' })).toEqual(['limit']);
    expect(await errors({ q: 'ab', limit: '0' })).toEqual(['limit']);
    expect(await errors({ q: 'ab', cursor: '0' })).toEqual(['cursor']);
    expect(await errors({})).toEqual(['q']);
  });
});

describe('P0 rate limits (429)', () => {
  it('search: one past the search budget in a minute is 429, across both search routes', async () => {
    const { svc } = make(rows(3, () => 'apple'));
    for (let i = 0; i < RATE_DEFAULTS.search.limit; i++)
      await (i % 2
        ? svc.searchAllConversations('me', q())
        : svc.searchInConversation('me', 'c', q()));
    expect(await status(svc.searchAllConversations('me', q()))).toBe(429);
    expect(await status(svc.searchInConversation('me', 'c', q()))).toBe(429);
    // another user keeps their own budget
    await expect(svc.searchAllConversations('you', q())).resolves.toBeDefined();
  });

  it('send: the 21st message in 10 s is 429 before any database work', async () => {
    const { svc, assertMembership } = make([]);
    for (let i = 0; i < RATE_DEFAULTS.send.limit; i++)
      chatRateLimiter.assert('send', 'me');
    assertMembership.mockClear();
    expect(
      await status(svc.sendMessage('me', 'c', { content: 'hi' } as never)),
    ).toBe(429);
    expect(assertMembership).not.toHaveBeenCalled();
  });

  it('socket message:send gets { success: false } with the same bilingual text (the gateway maps HttpException)', async () => {
    const gateway = Object.create(ChatGateway.prototype) as {
      handle: (
        c: unknown,
        fn: (u: unknown) => Promise<unknown>,
      ) => Promise<unknown>;
    };
    const ack = await gateway.handle(
      { data: { user: { id: 'me' } } },
      async () => {
        for (let i = 0; i <= RATE_DEFAULTS.send.limit; i++)
          chatRateLimiter.assert('send', 'me');
      },
    );
    expect(ack).toEqual({ success: false, message: RATE_LIMITED_MESSAGE.send });
  });

  it('invite (add group members): the 11th call in a minute is 429 before membership or admin checks', async () => {
    const findUnique = jest.fn();
    const svc = new ConversationsService(
      { conversations: { findUnique } } as never,
      {} as never,
      {} as never,
      {} as never,
    );
    for (let i = 0; i < RATE_DEFAULTS.invite.limit; i++)
      chatRateLimiter.assert('invite', 'me');
    expect(
      await status(
        svc.addGroupMembers('me', 'c', { member_user_ids: ['x'] } as never),
      ),
    ).toBe(429);
    expect(findUnique).not.toHaveBeenCalled();
  });
});
