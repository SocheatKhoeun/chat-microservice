import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { ConversationsService } from './conversations.service';
import { MessagesService } from '../messages/messages.service';
import { CallsService } from '../calls/calls.service';

/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument, @typescript-eslint/require-await */
/**
 * sec-oms-11b: a chat request is opened and accepted only by the trusted client (the OMS api, Basic auth).
 * While it is pending (conversations.request_by = requester), the requester can add no content to that
 * conversation, even straight with its own user token: no message, edit, reaction, forward, call or
 * "re-start". The receiver can still answer. Conversations without a pending request work as before.
 */
const CLIENT = 7;
type Conv = {
  id: number;
  hash: string;
  type: 'direct' | 'group';
  request_by: string | null;
  members: any[];
};

function harness(convs: Conv[] = []) {
  const users: Record<string, { id: string; oauth_client_id: number | null }> =
    {
      s: { id: 's', oauth_client_id: CLIENT },
      r: { id: 'r', oauth_client_id: CLIENT },
      o: { id: 'o', oauth_client_id: 99 }, // another client's user
    };
  const member = (uid: string) => ({
    user_id: uid,
    left_at: null,
    role: 'member',
    user: users[uid] ?? null,
  });
  const byHash = (h: string) => convs.find((c) => c.hash === h) ?? null;
  const writes: string[] = [];
  const prisma: any = {
    users: {
      findUnique: jest.fn(async ({ where }: any) => users[where.id] ?? null),
      create: jest.fn(async ({ data }: any) => {
        users[data.id] = { id: data.id, oauth_client_id: data.oauth_client_id };
        return users[data.id];
      }),
    },
    conversations: {
      findUnique: jest.fn(async ({ where }: any) => {
        const c = byHash(where.hash);
        return c
          ? { ...c, members: c.members.map((m) => member(m.user_id)) }
          : null;
      }),
      upsert: jest.fn(async ({ create }: any) => {
        let c = convs.find((x) => x.type === 'direct' && x.hash === 'dm');
        if (!c) {
          c = {
            id: convs.length + 1,
            hash: 'dm',
            type: 'direct',
            request_by: null,
            members: [],
          };
          convs.push({ ...c, ...{ created_by: create.created_by } });
          c = convs[convs.length - 1];
        }
        return c;
      }),
      update: jest.fn(async ({ where, data }: any) => {
        writes.push('conversations.update');
        const c = convs.find((x) => x.id === where.id)!;
        Object.assign(c, data);
        return { ...c, created_at: new Date(), updated_at: new Date() };
      }),
      findUniqueOrThrow: jest.fn(async ({ where }: any) =>
        convs.find((x) => x.id === where.id),
      ),
    },
    conversation_members: {
      createMany: jest.fn(async ({ data }: any) => {
        for (const d of data) {
          const c = convs.find((x) => x.id === d.conversation_id)!;
          if (!c.members.some((m) => m.user_id === d.user_id))
            c.members.push({ user_id: d.user_id });
        }
      }),
    },
    messages: {
      create: jest.fn(async ({ data }: any) => {
        writes.push('messages.create');
        return {
          id: 1,
          created_at: new Date(),
          attachments: [],
          reactions: [],
          reads: [],
          deliveries: [],
          ...data,
        };
      }),
    },
    calls: { create: jest.fn(async () => writes.push('calls.create')) },
  };
  // interactive (fn) or batch (array of started writes), as Prisma takes both
  prisma.$transaction = jest.fn(async (arg: any) =>
    Array.isArray(arg) ? Promise.all(arg) : arg(prisma),
  );
  const setting: any = {
    getS3PublicUrl: jest.fn(async () => 'https://s3'),
    getFileBaseUrl: jest.fn(async () => 'https://s3'),
  };
  const events: any = {
    safeBroadcast: jest.fn((fn: () => void) => fn()),
    notifyUser: jest.fn(),
    notifyUsers: jest.fn(),
    broadcast: jest.fn(),
    toConversation: jest.fn(),
    broadcastToConversation: jest.fn(),
  };
  const blocks: any = { assertNotBlocked: jest.fn(async () => undefined) };
  const conversations = new ConversationsService(
    prisma,
    setting,
    events,
    blocks,
  );
  const messages = new MessagesService(
    prisma,
    setting,
    conversations,
    events,
    blocks,
  );
  const calls = new CallsService(
    prisma,
    conversations,
    events,
    setting,
    blocks,
  );
  return { prisma, conversations, messages, calls, convs, writes, events };
}
const pending = (): Conv => ({
  id: 1,
  hash: 'dm',
  type: 'direct',
  request_by: 's',
  members: [{ user_id: 's' }, { user_id: 'r' }],
});

describe('sec-oms-11b trusted client opens a request', () => {
  it('creates / resumes the direct conversation, the sender is the pending requester, only the opener is written', async () => {
    const h = harness();
    const res = await h.conversations.openRequest(CLIENT, {
      sender_id: 's',
      receiver_id: 'r',
      message: 'FIXED OPENER',
    });
    expect(res.hash).toBe('dm');
    expect(h.convs[0].request_by).toBe('s');
    expect(h.prisma.messages.create).toHaveBeenCalledTimes(1);
    expect(h.prisma.messages.create.mock.calls[0][0].data.sender_id).toBe('s');
    expect(h.events.notifyUser).toHaveBeenCalledWith(
      'r',
      'conversation_started',
      expect.objectContaining({ sender_id: 's' }),
    );
  });

  it('refuses a user of another client (404) and yourself (400), with no write', async () => {
    const h = harness();
    await expect(
      h.conversations.openRequest(CLIENT, {
        sender_id: 's',
        receiver_id: 'o',
        message: 'x',
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      h.conversations.openRequest(CLIENT, {
        sender_id: 's',
        receiver_id: 's',
        message: 'x',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(h.writes).toEqual([]);
  });
});

describe('sec-oms-11b pending requester can add no content (own user token)', () => {
  const cases: [string, (h: ReturnType<typeof harness>) => Promise<unknown>][] =
    [
      [
        'send a message',
        (h) => h.messages.sendMessage('s', 'dm', { content: 'SECRET' }),
      ],
      [
        'edit a message',
        (h) => h.messages.editMessage('s', 'dm', 'm1', { content: 'SECRET' }),
      ],
      [
        'react',
        (h) =>
          h.messages.reactToMessage('s', 'dm', 'm1', { emoji: '👍' } as any),
      ],
      ['pin', (h) => h.messages.pinMessage('s', 'dm', 'm1')],
      [
        'forward into it',
        (h) =>
          h.messages.forwardMessage('s', 'dm', 'm1', {
            target_conversation_hash: 'dm',
          }),
      ],
      ['call', (h) => h.calls.initiateCall('s', 'dm', 'audio')],
      [
        're-start the direct conversation',
        (h) =>
          h.conversations.startDirectConversation(
            's',
            { user_id: 'r', message: 'SECRET' },
            CLIENT,
          ),
      ],
    ];
  it.each(cases)('%s -> 403, nothing written', async (_name, act) => {
    const h = harness([pending()]);
    await expect(act(h)).rejects.toBeInstanceOf(ForbiddenException);
    expect(h.writes).toEqual([]);
  });

  it('the receiver can still answer (e.g. the reject / accept note)', async () => {
    const h = harness([pending()]);
    await h.messages.sendMessage('r', 'dm', { content: 'no thanks' });
    expect(h.writes).toEqual(['messages.create']);
  });

  it('no pending request (same org, accepted, legacy): the requester chats as before', async () => {
    const h = harness([{ ...pending(), request_by: null }]);
    await h.messages.sendMessage('s', 'dm', { content: 'hello' });
    expect(h.writes).toEqual(['messages.create']);
  });
});

describe('sec-oms-11b trusted client accepts', () => {
  it('the receiver accepts -> request_by cleared, then the requester can send', async () => {
    const h = harness([pending()]);
    await expect(
      h.conversations.acceptRequest(CLIENT, 'dm', 'r'),
    ).resolves.toEqual({ hash: 'dm', accepted: true });
    expect(h.convs[0].request_by).toBeNull();
    await h.messages.sendMessage('s', 'dm', { content: 'hi' });
    expect(h.prisma.messages.create).toHaveBeenCalledTimes(1);
  });

  it('idempotent once accepted (no second write)', async () => {
    const h = harness([{ ...pending(), request_by: null }]);
    await h.conversations.acceptRequest(CLIENT, 'dm', 'r');
    expect(h.writes).toEqual([]);
  });

  it('the requester can never accept its own request (403); unknown / other client / non-member / group -> 404', async () => {
    const h = harness([
      pending(),
      {
        id: 2,
        hash: 'grp',
        type: 'group',
        request_by: 's',
        members: [{ user_id: 's' }, { user_id: 'r' }],
      },
    ]);
    await expect(
      h.conversations.acceptRequest(CLIENT, 'dm', 's'),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      h.conversations.acceptRequest(CLIENT, 'nope', 'r'),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      h.conversations.acceptRequest(99, 'dm', 'r'),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      h.conversations.acceptRequest(CLIENT, 'dm', 'o'),
    ).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      h.conversations.acceptRequest(CLIENT, 'grp', 'r'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(h.convs[0].request_by).toBe('s');
    expect(h.writes).toEqual([]);
  });
});
