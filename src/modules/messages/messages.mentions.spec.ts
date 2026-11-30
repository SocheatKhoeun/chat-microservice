import { HttpException } from '@nestjs/common';
import { MessagesService } from './messages.service';

const member = (id: string, muted = false) => ({
  user_id: id,
  left_at: null,
  role: 'member',
  is_mentions_muted: muted,
});
const TEXT = 'hi @Sok and @Dara';
const sok = { user_id: 'sok', offset: 3, length: 4 };
const dara = { user_id: 'dara', offset: 12, length: 5 };
const row = (over: Record<string, unknown> = {}) => ({
  id: 1,
  hash: 'm1',
  conversation_id: 7,
  sender_id: 'me',
  type: 'text',
  content: null,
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
  ...over,
});
const stored = (m: typeof sok, id: number) => ({
  id,
  message_id: 1,
  conversation_id: 7,
  mentioned_user_id: m.user_id,
  text_offset: m.offset,
  text_length: m.length,
  read_at: null,
});

function make({
  type = 'group',
  members = [member('me'), member('sok'), member('dara', true)],
  storedMentions = [] as ReturnType<typeof stored>[],
} = {}) {
  const create = jest.fn(async ({ data }: any) =>
    row({
      mentions: (data.mentions?.create ?? []).map((m: any, i: number) => ({
        id: i + 1,
        message_id: 1,
        ...m,
      })),
    }),
  );
  const mm = {
    findMany: jest.fn(async () => storedMentions),
    deleteMany: jest.fn(async (_args: any) => ({ count: 0 })),
    createMany: jest.fn(async (_args: any) => ({ count: 0 })),
    updateMany: jest.fn(async (_args: any) => ({ count: 0 })),
  };
  const update = jest.fn(async () => row({ mentions: [] }));
  const prisma = {
    messages: {
      create,
      update,
      findUnique: jest.fn(async () => row({ mentions: storedMentions })),
    },
    message_mentions: mm,
    $transaction: jest.fn((ops: Promise<unknown>[]) => Promise.all(ops)),
  };
  const events = {
    notifyUsers: jest.fn(),
    safeBroadcast: (fn: () => void) => fn(),
  };
  const push = { send: jest.fn(async () => 'sent') };
  const svc = new MessagesService(
    prisma as never,
    { getFileBaseUrl: jest.fn().mockResolvedValue('http://s3') } as never,
    {
      assertNotPendingRequester: jest.fn(),
      assertMembership: jest
        .fn()
        .mockResolvedValue({ id: 7, hash: 'c', name: 'Team', type, members }),
    } as never,
    events as never,
    { assertNotBlocked: jest.fn() } as never,
    push as never,
  );
  (
    svc as unknown as { broadcastToConversation: jest.Mock }
  ).broadcastToConversation = jest.fn();
  return { svc, create, mm, update, events, push, prisma };
}
const fail = async (p: Promise<unknown>) => {
  const e = (await p.catch((x: unknown) => x)) as HttpException;
  expect(e).toBeInstanceOf(HttpException);
  return [e.getStatus(), (e.getResponse() as { code: string }).code];
};

describe('Pb1 mentions on send', () => {
  it('stores ids + ranges, returns them, tells the mentioned users and asks the api push (muted-mentions left out)', async () => {
    const { svc, create, events, push } = make();
    const r = await svc.sendMessage('me', 'c', {
      content: TEXT,
      mentions: [dara, sok],
    } as never);
    expect(create.mock.calls[0][0].data.mentions.create).toEqual([
      {
        conversation_id: 7,
        mentioned_user_id: 'sok',
        text_offset: 3,
        text_length: 4,
      },
      {
        conversation_id: 7,
        mentioned_user_id: 'dara',
        text_offset: 12,
        text_length: 5,
      },
    ]);
    expect(r.mentions).toEqual([sok, dara]);
    expect(events.notifyUsers).toHaveBeenCalledWith(
      ['sok', 'dara'],
      'mention:new',
      {
        conversation_hash: 'c',
        message_hash: 'm1',
        message_id: 1,
        topic_id: null,
        sender_id: 'me',
      },
    );
    expect(push.send).toHaveBeenCalledWith({
      sender_id: 'me',
      user_ids: ['sok'],
      conversation_hash: 'c',
      conversation_name: 'Team',
    });
    expect(JSON.stringify(push.send.mock.calls)).not.toContain('hi @');
  });

  it('no mentions: nothing stored, no event, no push', async () => {
    const { svc, create, events, push } = make();
    await svc.sendMessage('me', 'c', { content: 'plain' } as never);
    expect(create.mock.calls[0][0].data.mentions).toBeUndefined();
    expect(events.notifyUsers).not.toHaveBeenCalled();
    expect(push.send).not.toHaveBeenCalled();
  });

  it('refuses bad mentions before any write: 400 by rule, 403 for a non-member', async () => {
    const direct = make({
      type: 'direct',
      members: [member('me'), member('sok')],
    });
    expect(
      await fail(
        direct.svc.sendMessage('me', 'c', {
          content: TEXT,
          mentions: [sok],
        } as never),
      ),
    ).toEqual([400, 'MENTION_NOT_GROUP']);
    const g = make();
    expect(
      await fail(
        g.svc.sendMessage('me', 'c', {
          content: TEXT,
          mentions: [{ ...sok, user_id: 'me' }],
        } as never),
      ),
    ).toEqual([400, 'MENTION_SELF']);
    expect(
      await fail(
        g.svc.sendMessage('me', 'c', {
          content: TEXT,
          mentions: [{ ...sok, offset: 0 }],
        } as never),
      ),
    ).toEqual([400, 'MENTION_OUT_OF_RANGE']);
    expect(
      await fail(
        g.svc.sendMessage('me', 'c', {
          content: TEXT,
          mentions: [{ ...sok, user_id: 'stranger' }],
        } as never),
      ),
    ).toEqual([403, 'MENTION_NOT_MEMBER']);
    const left = make({
      members: [
        member('me'),
        { ...member('sok'), left_at: new Date() } as never,
      ],
    });
    expect(
      await fail(
        left.svc.sendMessage('me', 'c', {
          content: TEXT,
          mentions: [sok],
        } as never),
      ),
    ).toEqual([403, 'MENTION_NOT_MEMBER']);
    expect(g.create).not.toHaveBeenCalled();
    expect(direct.create).not.toHaveBeenCalled();
  });
});

describe('Pb1 mentions on edit', () => {
  it('an app that sends no mentions keeps those still on an "@"; dropped ones are deleted; nobody is re-notified', async () => {
    const { svc, mm, events, push } = make({
      storedMentions: [stored(sok, 11), stored(dara, 12)],
    });
    await svc.editMessage('me', 'c', 'm1', { content: 'hi @Sok' } as never);
    expect(mm.deleteMany).toHaveBeenCalledWith({ where: { id: { in: [12] } } });
    expect(mm.createMany.mock.calls[0][0].data).toEqual([]);
    expect(events.notifyUsers).not.toHaveBeenCalled();
    expect(push.send).not.toHaveBeenCalled();
  });

  it('explicit mentions replace the set; only a newly mentioned user is told', async () => {
    const { svc, mm, events } = make({ storedMentions: [stored(sok, 11)] });
    await svc.editMessage('me', 'c', 'm1', {
      content: TEXT,
      mentions: [sok, dara],
    } as never);
    expect(mm.deleteMany).toHaveBeenCalledWith({ where: { id: { in: [-1] } } });
    expect(mm.createMany.mock.calls[0][0].data).toEqual([
      {
        message_id: 1,
        conversation_id: 7,
        mentioned_user_id: 'dara',
        text_offset: 12,
        text_length: 5,
      },
    ]);
    expect(events.notifyUsers).toHaveBeenCalledWith(
      ['dara'],
      'mention:new',
      expect.any(Object),
    );
  });

  it('mentions: [] clears them all', async () => {
    const { svc, mm } = make({
      storedMentions: [stored(sok, 11), stored(dara, 12)],
    });
    await svc.editMessage('me', 'c', 'm1', {
      content: TEXT,
      mentions: [],
    } as never);
    expect(mm.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: [11, 12] } },
    });
  });

  it('a bad mention on edit is refused before the transaction', async () => {
    const { svc, prisma } = make();
    expect(
      await fail(
        svc.editMessage('me', 'c', 'm1', {
          content: TEXT,
          mentions: [{ ...sok, user_id: 'me' }],
        } as never),
      ),
    ).toEqual([400, 'MENTION_SELF']);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});
