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
 * with P2028 because its interactive transaction was held open across round trips on a busy database
 * (7111 ms against Prisma's 5000 ms). The start now writes in one batch transaction (no interactive timer),
 * keeps the conversation idempotent on its unique direct_key and retries a write conflict.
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
 * A fake that behaves like MySQL under Prisma: upsert is a read, then a create that fails on the unique
 * direct_key (P2002) when another caller won; createMany skipDuplicates is INSERT IGNORE; a batch
 * transaction rolls back as a whole. `conflicts` batch transactions fail with P2034 (deadlock) first.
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
  let toFail = conflicts;
  let batches = 0;

  // a batch item is a deferred write: it runs only inside $transaction, like a PrismaPromise
  const deferred = (write: () => any) => ({ write });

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
      upsert: jest.fn(async ({ where, create }: any) => {
        const found = convs.find((c) => c.direct_key === where.direct_key);
        await tick(); // the gap between the read and the insert, where a race lives
        if (found) return found;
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
        return c;
      }),
      findUniqueOrThrow: jest.fn(async ({ where }: any) => {
        await tick();
        const c = convs.find((x) => x.direct_key === where.direct_key);
        if (!c) throw known('P2025');
        return c;
      }),
      update: jest.fn(({ where, data }: any) =>
        deferred(() => {
          const c = convs.find((x) => x.id === where.id)!;
          Object.assign(c, data);
          return c;
        }),
      ),
    },
    conversation_members: {
      createMany: jest.fn(({ data }: any) =>
        deferred(() => {
          for (const d of data)
            members.add(`${d.conversation_id}:${d.user_id}`);
          return { count: data.length };
        }),
      ),
    },
    messages: {
      create: jest.fn(({ data }: any) =>
        deferred(() => {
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
        }),
      ),
    },
    $transaction: jest.fn(async (arg: any) => {
      if (typeof arg === 'function') {
        interactive.push(1);
        return arg(prisma);
      }
      batches++;
      await tick();
      if (toFail > 0) {
        toFail--;
        throw known('P2034'); // rolled back: nothing of this batch is written
      }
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
    batches: () => batches,
  };
}

describe('chat-direct-conv-tx-timeout: direct conversation start', () => {
  it('20 starts at once from A to B: all 201, one conversation, two members, 20 messages, no interactive transaction', async () => {
    const h = harness();
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) =>
        h.service.startDirectConversation(
          'a',
          { user_id: 'b', message: `hello ${i}` } as any,
          CLIENT,
        ),
      ),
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
    expect(h.interactive).toEqual([]);
  });

  it('20 starts at once in both directions still make one conversation', async () => {
    const h = harness();
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) =>
        i % 2
          ? h.service.startDirectConversation(
              'a',
              { user_id: 'b', message: 'x' } as any,
              CLIENT,
            )
          : h.service.startDirectConversation(
              'b',
              { user_id: 'a', message: 'y' } as any,
              CLIENT,
            ),
      ),
    );
    expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
    expect(h.convs).toHaveLength(1);
    expect(h.messages).toHaveLength(20);
  });

  it('a write conflict (P2034) is retried and writes the message once', async () => {
    const h = harness(2);
    const res = await h.service.startDirectConversation(
      'a',
      { user_id: 'b', message: 'hi' } as any,
      CLIENT,
    );
    expect(res.id).toBe(1);
    expect(h.batches()).toBe(3);
    expect(h.messages).toHaveLength(1);
  });

  it('a conflict that does not clear after 3 tries is reported, with nothing half-written', async () => {
    const h = harness(5);
    await expect(
      h.service.startDirectConversation(
        'a',
        { user_id: 'b', message: 'hi' } as any,
        CLIENT,
      ),
    ).rejects.toMatchObject({ code: 'P2034' });
    expect(h.batches()).toBe(3);
    expect(h.messages).toHaveLength(0);
    expect(h.members.size).toBe(0);
  });

  it('openRequest (trusted client) writes members, the hold and the opener in one batch', async () => {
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
    expect(h.messages).toHaveLength(20);
    expect(h.interactive).toEqual([]);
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
