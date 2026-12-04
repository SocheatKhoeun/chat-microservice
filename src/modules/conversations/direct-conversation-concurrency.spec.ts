import { Prisma } from '../../../generated/prisma/client';
import { ConversationsService } from './conversations.service';
import { directConversationKey } from '../../common/utils/conversation-key.util';
import {
  isRetryableTxError,
  withTxRetry,
} from '../../common/utils/prisma-error.util';

/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument, @typescript-eslint/require-await */
/**
 * chat-direct-conv-tx-timeout (full smoke 2026-12-04 05:27, mini2): POST /conversations/direct answered 500
 * with P2028: its interactive transaction (INSERT IGNORE of both members, a read, the message) was held open
 * across round trips on a busy database, 7111 ms against Prisma's 5000 ms. With 20 starts at once on a real
 * MySQL the same member INSERT IGNOREs also deadlocked (1213 -> P2034): 23 of 40 answered 500 on the old
 * code. Now the conversation is made once together with both members (unique direct_key, a loser of the
 * race reads the winner's row) and a start writes one row, its message; a write conflict is retried.
 */
const CLIENT = 7;
const known = (code: string) =>
  new Prisma.PrismaClientKnownRequestError(`synthetic ${code}`, {
    code,
    clientVersion: 'test',
  });
const tick = () => new Promise((r) => setImmediate(r));

type Conv = {
  id: number;
  hash: string;
  type: 'direct';
  direct_key: string;
  request_by: string | null;
  created_at: Date;
  updated_at: Date;
};

/**
 * A fake that behaves like MySQL under Prisma: upsert is a read, then a create (with its nested members)
 * that fails on the unique direct_key (P2002) when another caller won. A write is lazy like a
 * PrismaPromise: it runs when awaited or inside a batch $transaction, which rolls back as a whole.
 * The first `conflicts` message writes fail with P2034 (deadlock).
 */
function harness(conflicts = 0) {
  const users: Record<string, { id: string; oauth_client_id: number }> = {
    a: { id: 'a', oauth_client_id: CLIENT },
    b: { id: 'b', oauth_client_id: CLIENT },
  };
  const convs: Conv[] = [];
  const members = new Set<string>();
  const messages: any[] = [];
  const interactive: number[] = [];
  const memberWrites: number[] = [];
  let toFail = conflicts;
  let messageTries = 0;

  const lazy = (write: () => any) => ({
    write,
    then(res: (v: any) => void, rej: (e: unknown) => void) {
      tick()
        .then(() => res(write()))
        .catch(rej);
    },
  });
  const membersOf = (c: Conv) =>
    [...members]
      .filter((m) => m.startsWith(`${c.id}:`))
      .map((m) => ({ user_id: m.slice(m.indexOf(':') + 1) }));
  const messageWrite = (data: any) => () => {
    messageTries++;
    if (toFail > 0) {
      toFail--;
      throw known('P2034');
    }
    const m = {
      id: messages.length + 1,
      created_at: new Date(),
      updated_at: new Date(),
      attachments: [],
      reactions: [],
      reads: [],
      deliveries: [],
      ...data,
    };
    messages.push(m);
    return m;
  };

  const prisma: any = {
    users: {
      findUnique: jest.fn(async ({ where, select }: any) => {
        await tick();
        const u = users[where.id];
        if (!u) return null;
        if (select?.oauth_client)
          return { oauth_client: { first_contact_server_only: false } };
        return u;
      }),
    },
    conversations: {
      upsert: jest.fn(async ({ where, create, include }: any) => {
        const found = convs.find((c) => c.direct_key === where.direct_key);
        await tick(); // the gap between the read and the insert, where a race lives
        if (found)
          return include ? { ...found, members: membersOf(found) } : found;
        if (convs.some((c) => c.direct_key === where.direct_key))
          throw known('P2002');
        const c: Conv = {
          id: convs.length + 1,
          hash: create.hash,
          type: 'direct',
          direct_key: create.direct_key,
          request_by: null,
          created_at: new Date(),
          updated_at: new Date(),
        };
        convs.push(c);
        for (const m of create.members?.create ?? [])
          members.add(`${c.id}:${m.user_id}`);
        return include ? { ...c, members: membersOf(c) } : c;
      }),
      findUniqueOrThrow: jest.fn(async ({ where, include }: any) => {
        await tick();
        const c = convs.find((x) => x.direct_key === where.direct_key);
        if (!c) throw known('P2025');
        return include ? { ...c, members: membersOf(c) } : c;
      }),
      update: jest.fn(({ where, data }: any) =>
        lazy(() => {
          const c = convs.find((x) => x.id === where.id)!;
          Object.assign(c, data);
          return c;
        }),
      ),
    },
    conversation_members: {
      createMany: jest.fn(({ data }: any) =>
        lazy(() => {
          memberWrites.push(data.length);
          for (const d of data)
            members.add(`${d.conversation_id}:${d.user_id}`);
          return { count: data.length };
        }),
      ),
    },
    messages: {
      create: jest.fn(({ data }: any) => lazy(messageWrite(data))),
    },
    $transaction: jest.fn(async (arg: any) => {
      if (typeof arg === 'function') {
        interactive.push(1);
        return arg(prisma);
      }
      await tick();
      return arg.map((item: any) => item.write());
    }),
  };
  const setting: any = { getFileBaseUrl: jest.fn(async () => 'https://s3') };
  const events: any = {
    safeBroadcast: jest.fn((fn: () => void) => fn()),
    notifyUser: jest.fn(),
  };
  const blocks: any = { assertNotBlocked: jest.fn(async () => undefined) };
  const service = new ConversationsService(prisma, setting, events, blocks);
  return {
    prisma,
    service,
    convs,
    members,
    messages,
    interactive,
    memberWrites,
    messageTries: () => messageTries,
  };
}

const start = (h: ReturnType<typeof harness>, from: string, to: string) =>
  h.service.startDirectConversation(
    from,
    { user_id: to, message: `hello ${from}` },
    CLIENT,
  );

describe('chat-direct-conv-tx-timeout: direct conversation start', () => {
  it('20 starts at once from A to B: all succeed, one conversation, two members, 20 messages', async () => {
    const h = harness();
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, () => start(h, 'a', 'b')),
    );
    expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
    expect(h.convs).toHaveLength(1);
    expect(h.convs[0].direct_key).toBe(directConversationKey('a', 'b'));
    const ids = new Set(
      results.map((r) => (r as PromiseFulfilledResult<any>).value.id),
    );
    expect([...ids]).toEqual([h.convs[0].id]);
    expect([...h.members].sort()).toEqual(['1:a', '1:b']);
    expect(h.messages).toHaveLength(20);
    expect(new Set(h.messages.map((m) => m.hash)).size).toBe(20);
    // no interactive transaction, and no INSERT IGNORE of member rows racing each other
    expect(h.interactive).toEqual([]);
    expect(h.memberWrites).toEqual([]);
  });

  it('20 starts at once in both directions still make one conversation', async () => {
    const h = harness();
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) =>
        i % 2 ? start(h, 'a', 'b') : start(h, 'b', 'a'),
      ),
    );
    expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
    expect(h.convs).toHaveLength(1);
    expect(h.members.size).toBe(2);
    expect(h.messages).toHaveLength(20);
  });

  it('a conversation from before this change that lacks a member gets it once', async () => {
    const h = harness();
    h.convs.push({
      id: 1,
      hash: 'old',
      type: 'direct',
      direct_key: directConversationKey('a', 'b'),
      request_by: null,
      created_at: new Date(),
      updated_at: new Date(),
    });
    h.members.add('1:a');
    await start(h, 'a', 'b');
    expect([...h.members].sort()).toEqual(['1:a', '1:b']);
    expect(h.memberWrites).toEqual([1]);
    await start(h, 'b', 'a');
    expect(h.memberWrites).toEqual([1]);
  });

  it('a write conflict (P2034) is retried and writes the message once', async () => {
    const h = harness(2);
    const res = await start(h, 'a', 'b');
    expect(res.id).toBe(1);
    expect(h.messageTries()).toBe(3);
    expect(h.messages).toHaveLength(1);
  });

  it('a conflict that does not clear after 3 tries is reported, with no message written', async () => {
    const h = harness(5);
    await expect(start(h, 'a', 'b')).rejects.toMatchObject({
      code: 'P2034',
    });
    expect(h.messageTries()).toBe(3);
    expect(h.messages).toHaveLength(0);
  });

  it('openRequest (trusted client): 20 at once, the hold and the opener in one batch, never interactive', async () => {
    const h = harness();
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, () =>
        h.service.openRequest(CLIENT, {
          sender_id: 'a',
          receiver_id: 'b',
          message: 'opener',
        }),
      ),
    );
    expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
    expect(h.convs).toHaveLength(1);
    expect(h.convs[0].request_by).toBe('a');
    expect(h.members.size).toBe(2);
    expect(h.messages).toHaveLength(20);
    expect(h.interactive).toEqual([]);
    expect(h.prisma.$transaction).toHaveBeenCalledTimes(20);
  });

  it('openRequest with hold:false writes only the opener', async () => {
    const h = harness();
    await h.service.openRequest(CLIENT, {
      sender_id: 'a',
      receiver_id: 'b',
      message: 'opener',
      hold: false,
    });
    expect(h.convs[0].request_by).toBeNull();
    expect(h.messages).toHaveLength(1);
    expect(h.prisma.$transaction).not.toHaveBeenCalled();
  });
});

describe('withTxRetry', () => {
  it('retries only P2034 and P2028', () => {
    expect(isRetryableTxError(known('P2034'))).toBe(true);
    expect(isRetryableTxError(known('P2028'))).toBe(true);
    expect(isRetryableTxError(known('P2002'))).toBe(false);
    expect(isRetryableTxError(new Error('P2034'))).toBe(false);
  });

  it('throws any other error at once', async () => {
    const run = jest.fn(async () => {
      throw known('P2002');
    });
    await expect(withTxRetry(run)).rejects.toMatchObject({ code: 'P2002' });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('returns the first success after retryable errors', async () => {
    let n = 0;
    const run = jest.fn(async () => {
      if (++n < 3) throw known('P2028');
      return 'ok';
    });
    await expect(withTxRetry(run)).resolves.toBe('ok');
    expect(run).toHaveBeenCalledTimes(3);
  });
});
