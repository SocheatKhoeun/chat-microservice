import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { ConversationsService } from './conversations.service';
import { directConversationKey } from '../../common/utils/conversation-key.util';

/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument, @typescript-eslint/require-await */
/**
 * sec-oms-11d: oauth_clients.first_contact_server_only (default OFF). ON: a user token may only resume an
 * existing direct conversation, and a group may hold only the actor's accepted contacts (a direct
 * conversation with request_by null). Every refusal is the same 403, before any user lookup, so it says
 * nothing about the target. The flag is read from the actor's client row, never from the request.
 * The trusted open route with hold:false opens a same-org first contact with no request hold.
 */
const CLIENT = 7;
type Conv = {
  id: number;
  hash: string;
  type: 'direct' | 'group';
  direct_key: string | null;
  request_by: string | null;
  members: { user_id: string; left_at: Date | null; role?: string }[];
};

function harness(flag: boolean) {
  const clients: Record<number, { first_contact_server_only: boolean }> = {
    [CLIENT]: { first_contact_server_only: flag },
  };
  const users: Record<string, { id: string; oauth_client_id: number | null }> =
    {};
  for (const id of ['a', 'b', 'c', 'p', 'g'])
    users[id] = { id, oauth_client_id: CLIENT };
  const convs: Conv[] = [];
  const direct = (x: string, y: string, request_by: string | null = null) =>
    convs.push({
      id: convs.length + 1,
      hash: `dm-${x}-${y}`,
      type: 'direct',
      direct_key: directConversationKey(x, y),
      request_by,
      members: [
        { user_id: x, left_at: null },
        { user_id: y, left_at: null },
      ],
    });
  // a-b accepted contacts; a-p a pending request from p (a is the receiver); a-c none
  direct('a', 'b');
  direct('p', 'a', 'p');
  convs.push({
    id: 50,
    hash: 'grp',
    type: 'group',
    direct_key: null,
    request_by: null,
    members: [{ user_id: 'a', left_at: null, role: 'owner' }],
  });
  const created: string[] = [];
  const has = (c: Conv, uid: string) =>
    c.members.some((m) => m.user_id === uid && !m.left_at);
  const prisma: any = {
    users: {
      findUnique: jest.fn(async ({ where, select }: any) => {
        const u = users[where.id];
        if (!u) return null;
        if (select?.oauth_client)
          return {
            oauth_client:
              u.oauth_client_id == null ? null : clients[u.oauth_client_id],
          };
        return u;
      }),
      findMany: jest.fn(async ({ where }: any) =>
        where.id.in.filter((id: string) => users[id]).map((id) => ({ id })),
      ),
      create: jest.fn(async ({ data }: any) => {
        created.push(data.id);
        users[data.id] = { id: data.id, oauth_client_id: data.oauth_client_id };
        return users[data.id];
      }),
    },
    conversations: {
      findFirst: jest.fn(async ({ where }: any) => {
        const c = convs.find(
          (x) =>
            x.direct_key === where.direct_key &&
            x.type === where.type &&
            has(x, where.members.some.user_id),
        );
        return c ? { id: c.id } : null;
      }),
      findMany: jest.fn(async ({ where }: any) =>
        convs
          .filter(
            (x) =>
              x.type === where.type &&
              x.request_by === where.request_by &&
              where.direct_key.in.includes(x.direct_key) &&
              has(x, where.members.some.user_id),
          )
          .map((x) => ({ direct_key: x.direct_key })),
      ),
      findUnique: jest.fn(async ({ where }: any) => {
        const c = convs.find((x) => x.hash === where.hash);
        return c
          ? {
              ...c,
              members: c.members.map((m) => ({
                ...m,
                nickname: null,
                joined_at: new Date(),
                user: users[m.user_id],
              })),
            }
          : null;
      }),
      upsert: jest.fn(async ({ where, create }: any) => {
        let c = convs.find((x) => x.direct_key === where.direct_key);
        if (!c) {
          c = {
            id: convs.length + 1,
            hash: create.hash,
            type: 'direct',
            direct_key: where.direct_key,
            request_by: null,
            members: [],
          };
          convs.push(c);
        }
        return c;
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const c = convs.find((x) => x.id === where.id)!;
        Object.assign(c, data);
        return c;
      }),
      findUniqueOrThrow: jest.fn(async ({ where }: any) => ({
        ...convs.find((x) => x.id === where.id)!,
        members: [],
      })),
      create: jest.fn(async ({ data }: any) => {
        const c: Conv = {
          id: 100 + convs.length,
          hash: data.hash,
          type: 'group',
          direct_key: null,
          request_by: null,
          members: [],
        };
        convs.push(c);
        return c;
      }),
    },
    conversation_members: {
      createMany: jest.fn(async ({ data }: any) => {
        for (const d of data) {
          const c = convs.find((x) => x.id === d.conversation_id)!;
          if (!c.members.some((m) => m.user_id === d.user_id))
            c.members.push({ user_id: d.user_id, left_at: null });
        }
      }),
    },
    messages: {
      create: jest.fn(async ({ data }: any) => ({
        id: 1,
        created_at: new Date(),
        attachments: [],
        reactions: [],
        reads: [],
        deliveries: [],
        ...data,
      })),
    },
  };
  // interactive (fn) or batch (array of started writes), as Prisma takes both
  prisma.$transaction = jest.fn(async (arg: any) =>
    Array.isArray(arg) ? Promise.all(arg) : arg(prisma),
  );
  const svc = new ConversationsService(
    prisma,
    {
      getS3PublicUrl: jest.fn(async () => 'https://s3'),
      getFileBaseUrl: jest.fn(async () => 'https://s3'),
    } as any,
    {
      safeBroadcast: jest.fn((fn: () => void) => fn()),
      notifyUser: jest.fn(),
      notifyUsers: jest.fn(),
      broadcastToConversation: jest.fn(),
    } as any,
    { assertNotBlocked: jest.fn(async () => undefined) } as any,
  );
  return { svc, prisma, convs, created, users };
}

const start = (h: ReturnType<typeof harness>, from: string, to: string) =>
  h.svc.startDirectConversation(from, { user_id: to, message: 'hi' }, CLIENT);
const group = (h: ReturnType<typeof harness>, ids: string[]) =>
  h.svc.createGroupConversation('a', {
    name: 'g',
    member_user_ids: ids,
  });
const add = (h: ReturnType<typeof harness>, ids: string[]) =>
  h.svc.addGroupMembers('a', 'grp', { member_user_ids: ids });

describe('sec-oms-11d first contact only via the server: flag OFF (unchanged)', () => {
  it('a user token starts a new pair, groups take any existing user, unknown users stay 404', async () => {
    const h = harness(false);
    await expect(start(h, 'a', 'c')).resolves.toBeDefined();
    await expect(start(h, 'a', 'new-user')).resolves.toBeDefined();
    expect(h.created).toEqual(['new-user']);
    await expect(group(h, ['c', 'g'])).resolves.toBeDefined();
    await expect(add(h, ['c'])).resolves.toBeDefined();
    await expect(add(h, ['ghost'])).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('sec-oms-11d first contact only via the server: flag ON', () => {
  it('a user token resumes an existing conversation (accepted, or answering a request)', async () => {
    const h = harness(true);
    await expect(start(h, 'a', 'b')).resolves.toBeDefined();
    await expect(start(h, 'a', 'p')).resolves.toBeDefined(); // the receiver answers p's request
  });

  it('a new pair or an unknown user: the same 403, no user created, no conversation made', async () => {
    const h = harness(true);
    const before = h.convs.length;
    const errors = await Promise.all(
      ['c', 'ghost'].map((to) => start(h, 'a', to).catch((e) => e)),
    );
    for (const e of errors) expect(e).toBeInstanceOf(ForbiddenException);
    expect(errors[0].message).toBe(errors[1].message);
    expect(h.created).toEqual([]);
    expect(h.convs.length).toBe(before);
    expect(h.prisma.conversations.upsert).not.toHaveBeenCalled();
  });

  it('the pending requester still gets the hold refusal, not a way in', async () => {
    const h = harness(true);
    await expect(start(h, 'p', 'a')).rejects.toThrow(
      /Wait until your chat request/,
    );
  });

  it('groups: only accepted contacts; pending, stranger or unknown -> the same 403 before the lookup', async () => {
    const h = harness(true);
    await expect(group(h, ['b'])).resolves.toBeDefined();
    const msgs = new Set<string>();
    for (const ids of [['b', 'c'], ['p'], ['ghost'], ['b', 'ghost']]) {
      const e = await group(h, ids).catch((x) => x);
      expect(e).toBeInstanceOf(ForbiddenException);
      msgs.add(e.message);
    }
    for (const ids of [['c'], ['ghost'], ['p']]) {
      const e = await add(h, ids).catch((x) => x);
      expect(e).toBeInstanceOf(ForbiddenException);
      msgs.add(e.message);
    }
    expect(msgs.size).toBe(1);
    expect(h.prisma.users.findMany).toHaveBeenCalledTimes(1); // only the allowed create looked users up
    await expect(add(h, ['b'])).resolves.toBeDefined();
  });

  it('the flag is per client: a user of another client (flag OFF) is not limited', async () => {
    const h = harness(true);
    h.users.x = { id: 'x', oauth_client_id: 8 };
    await expect(start(h, 'x', 'c')).resolves.toBeDefined();
  });

  it('the trusted route still opens a first contact with the flag ON: hold (cross-org) and hold:false (same org)', async () => {
    const h = harness(true);
    await h.svc.openRequest(CLIENT, {
      sender_id: 'a',
      receiver_id: 'c',
      message: 'FIXED',
    });
    const ac = h.convs.find(
      (x) => x.direct_key === directConversationKey('a', 'c'),
    )!;
    expect(ac.request_by).toBe('a');
    await h.svc.openRequest(CLIENT, {
      sender_id: 'g',
      receiver_id: 'b',
      message: 'FIXED',
      hold: false,
    });
    const gb = h.convs.find(
      (x) => x.direct_key === directConversationKey('g', 'b'),
    )!;
    expect(gb.request_by).toBeNull();
    expect(gb.members.map((m) => m.user_id).sort()).toEqual(['b', 'g']);
    await expect(start(h, 'g', 'b')).resolves.toBeDefined(); // now an existing pair
  });

  it('hold:false never lifts a pending hold and the pending requester adds nothing', async () => {
    const h = harness(true);
    await expect(
      h.svc.openRequest(CLIENT, {
        sender_id: 'p',
        receiver_id: 'a',
        message: 'FIXED',
        hold: false,
      }),
    ).rejects.toThrow(/Wait until your chat request/);
    const pa = h.convs.find(
      (x) => x.direct_key === directConversationKey('p', 'a'),
    )!;
    expect(pa.request_by).toBe('p');
    expect(h.prisma.messages.create).not.toHaveBeenCalled();
  });
});
