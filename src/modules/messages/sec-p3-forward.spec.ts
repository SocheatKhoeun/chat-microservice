/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/require-await */
import { ForbiddenException, HttpException } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { MessagesService } from './messages.service';
import { encryptMessageContent } from '../../common/utils/message-crypto.util';
import { setMessageKeyringForTest } from '../../common/utils/message-keyring';
import {
  RATE_DEFAULTS,
  chatRateLimiter,
} from '../../common/services/rate-limit/rate-limit';

beforeAll(() =>
  setMessageKeyringForTest({
    activeId: 'k1',
    keys: new Map([['k1', randomBytes(32)]]),
  }),
);
afterAll(() => setMessageKeyringForTest(undefined));
beforeEach(() => chatRateLimiter.reset());

const source = {
  id: 5,
  hash: 'm1',
  conversation_id: 7,
  sender_id: 'other',
  type: 'text',
  topic_id: null,
  deleted_at: null,
  edited_at: null,
  original_sender_id: null,
  contact_user_id: null,
  replied_message_id: null,
  replied_message: null,
  ...encryptMessageContent('hello'),
  attachments: [],
  reactions: [],
  reads: [],
  deliveries: [],
  mentions: [],
  created_at: new Date(),
  updated_at: new Date(),
};

function make(target: 'direct' | 'group', blocked = false) {
  const create = jest.fn(async ({ data }: any) => ({
    ...source,
    id: 9,
    hash: data.hash,
    conversation_id: 8,
    sender_id: data.sender_id,
  }));
  const assertNotBlocked = jest.fn(async () => {
    if (blocked) throw new ForbiddenException('blocked');
  });
  const conv = (hash: string, type: string) => ({
    id: hash === 'src' ? 7 : 8,
    hash,
    type,
    members: [
      { user_id: 'me', left_at: null, role: 'member' },
      { user_id: 'peer', left_at: null, role: 'member' },
    ],
  });
  const svc = new MessagesService(
    {
      messages: { create, findUnique: jest.fn(async () => source) },
    } as never,
    { getFileBaseUrl: jest.fn().mockResolvedValue('http://s3') } as never,
    {
      assertNotPendingRequester: jest.fn(),
      assertMembership: jest.fn(async (hash: string) =>
        conv(hash, hash === 'src' ? 'group' : target),
      ),
    } as never,
    {
      notifyUsers: jest.fn(),
      broadcastToConversation: jest.fn(),
      safeBroadcast: (fn: () => void) => fn(),
    } as never,
    { assertNotBlocked } as never,
    { send: jest.fn() } as never,
  );
  const fwd = () =>
    svc.forwardMessage('me', 'src', 'm1', { target_conversation_hash: 'dst' });
  return { svc, create, assertNotBlocked, fwd };
}

const status = async (p: Promise<unknown>) => {
  const e = await p.then(
    () => null,
    (x: unknown) => x,
  );
  if (!(e instanceof HttpException)) throw new Error('not an HttpException');
  return e.getStatus();
};

describe('sec P3 #5 forward = a send (block rule + send budget)', () => {
  it('into a direct chat with a user who blocked me: 403, nothing created', async () => {
    const t = make('direct', true);
    expect(await status(t.fwd())).toBe(403);
    expect(t.assertNotBlocked).toHaveBeenCalledWith('me', 'peer');
    expect(t.create).not.toHaveBeenCalled();
  });

  it('into a direct chat with no block: forwarded, the block rule asked', async () => {
    const t = make('direct');
    await t.fwd();
    expect(t.assertNotBlocked).toHaveBeenCalledWith('me', 'peer');
    expect(t.create).toHaveBeenCalledTimes(1);
  });

  it('into a group: no block lookup (as a send)', async () => {
    const t = make('group');
    await t.fwd();
    expect(t.assertNotBlocked).not.toHaveBeenCalled();
    expect(t.create).toHaveBeenCalledTimes(1);
  });

  it('spends the send budget: past it 429, before any read', async () => {
    const t = make('group');
    for (let i = 0; i < RATE_DEFAULTS.send.limit; i++) await t.fwd();
    const before = t.create.mock.calls.length;
    expect(await status(t.fwd())).toBe(429);
    expect(t.create.mock.calls.length).toBe(before);
  });

  it('sends and forwards share one budget', async () => {
    const t = make('group');
    for (let i = 0; i < RATE_DEFAULTS.send.limit; i++)
      chatRateLimiter.assert('send', 'me');
    expect(await status(t.fwd())).toBe(429);
  });
});
