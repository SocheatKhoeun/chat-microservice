/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/require-await */
import { randomBytes } from 'node:crypto';
import { MessagesService } from './messages.service';
import { MessageResponseDto } from './messages.model';
import { encryptMessageContent } from '../../common/utils/message-crypto.util';
import { setMessageKeyringForTest } from '../../common/utils/message-keyring';
import { chatRateLimiter } from '../../common/services/rate-limit/rate-limit';
import {
  DISAPPEAR_SECONDS,
  chatTimer,
  expiryFor,
  forwardExpiry,
} from '../../common/utils/disappearing';

/** T4 disappearing messages: who gets stamped, and with what. */
const ON = { CHAT_DISAPPEARING: 'on' } as NodeJS.ProcessEnv;
const OFF = {} as NodeJS.ProcessEnv;
const NOW = new Date('2026-12-06T00:00:00Z');
const DAY = 86400;
const plus = (s: number) => new Date(NOW.getTime() + s * 1000);

beforeAll(() =>
  setMessageKeyringForTest({
    activeId: 'k1',
    keys: new Map([['k1', randomBytes(32)]]),
  }),
);
afterAll(() => setMessageKeyringForTest(undefined));
beforeEach(() => chatRateLimiter.reset());
afterEach(() => delete process.env.CHAT_DISAPPEARING);

describe('T4 timer rules (disappearing.ts)', () => {
  it('the allowed set is 1 day / 1 week / 1 month, nothing else', () => {
    expect(DISAPPEAR_SECONDS).toEqual([86400, 604800, 2592000]);
  });

  it('a direct chat with a timer stamps sent + timer; flag off, group, off or an odd value stamp nothing', () => {
    const direct = { type: 'direct' as const, disappear_after_s: DAY };
    expect(expiryFor(direct, NOW, ON)).toEqual(plus(DAY));
    expect(expiryFor(direct, NOW, OFF)).toBeNull();
    expect(
      expiryFor({ type: 'group' as const, disappear_after_s: DAY }, NOW, ON),
    ).toBeNull();
    expect(
      expiryFor({ type: 'direct' as const, disappear_after_s: null }, NOW, ON),
    ).toBeNull();
    expect(
      expiryFor({ type: 'direct' as const, disappear_after_s: 3600 }, NOW, ON),
    ).toBeNull();
    expect(chatTimer(direct, OFF)).toBeNull();
    expect(chatTimer(direct, ON)).toBe(DAY);
  });

  it('a forward expires at min(source expiry, target timer); the source expiry holds even with the flag off', () => {
    const timed = { type: 'direct' as const, disappear_after_s: 604800 };
    const plain = { type: 'direct' as const, disappear_after_s: null };
    expect(forwardExpiry(plus(60), timed, NOW, ON)).toEqual(plus(60));
    expect(forwardExpiry(plus(2_000_000), timed, NOW, ON)).toEqual(
      plus(604800),
    );
    expect(forwardExpiry(null, timed, NOW, ON)).toEqual(plus(604800));
    expect(forwardExpiry(plus(60), plain, NOW, ON)).toEqual(plus(60));
    expect(forwardExpiry(plus(60), timed, NOW, OFF)).toEqual(plus(60));
    expect(forwardExpiry(null, plain, NOW, ON)).toBeNull();
  });
});

const sourceRow = (expires_at: Date | null) => ({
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
  expires_at,
  ...encryptMessageContent('hello'),
  attachments: [],
  reactions: [],
  reads: [],
  deliveries: [],
  mentions: [],
  link_preview: null,
  created_at: new Date(),
  updated_at: new Date(),
});

function make(
  target: { type: string; disappear_after_s: number | null },
  srcExpires: Date | null = null,
) {
  const create = jest.fn(async ({ data }: any) => ({
    ...sourceRow(null),
    id: 9,
    hash: data.hash,
    conversation_id: 8,
    sender_id: data.sender_id,
    expires_at: data.expires_at ?? null,
  }));
  const conv = (hash: string) => ({
    id: hash === 'src' ? 7 : 8,
    hash,
    type: hash === 'src' ? 'direct' : target.type,
    disappear_after_s: hash === 'src' ? null : target.disappear_after_s,
    request_by: null,
    members: [
      { user_id: 'me', left_at: null, role: 'member' },
      { user_id: 'peer', left_at: null, role: 'member' },
    ],
  });
  const svc = new MessagesService(
    {
      messages: {
        create,
        findUnique: jest.fn(async () => sourceRow(srcExpires)),
      },
    } as never,
    { getFileBaseUrl: jest.fn().mockResolvedValue('http://s3') } as never,
    {
      assertNotPendingRequester: jest.fn(),
      assertMembership: jest.fn(async (hash: string) => conv(hash)),
    } as never,
    {
      notifyUsers: jest.fn(),
      broadcastToConversation: jest.fn(),
      safeBroadcast: (fn: () => void) => fn(),
    } as never,
    { assertNotBlocked: jest.fn() } as never,
    { send: jest.fn() } as never,
  );
  return { svc, create };
}

describe('T4 stamping on the send paths', () => {
  it('a send into a timed direct chat is stamped (about now + timer) and the response carries expires_at', async () => {
    process.env.CHAT_DISAPPEARING = 'on';
    const t = make({ type: 'direct', disappear_after_s: DAY });
    const before = Date.now();
    const r = await t.svc.sendMessage('me', 'dst', { content: 'hi' });
    const stamped = t.create.mock.calls[0][0].data.expires_at as Date;
    expect(stamped.getTime()).toBeGreaterThanOrEqual(before + DAY * 1000);
    expect(stamped.getTime()).toBeLessThanOrEqual(Date.now() + DAY * 1000);
    expect(r.expires_at).toEqual(stamped);
  });

  it('flag off: the same chat stamps nothing (expires_at null)', async () => {
    const t = make({ type: 'direct', disappear_after_s: DAY });
    const r = await t.svc.sendMessage('me', 'dst', { content: 'hi' });
    expect(t.create.mock.calls[0][0].data.expires_at).toBeNull();
    expect(r.expires_at).toBeNull();
  });

  it('a group never stamps, even with a stray timer value', async () => {
    process.env.CHAT_DISAPPEARING = 'on';
    const t = make({ type: 'group', disappear_after_s: DAY });
    await t.svc.sendMessage('me', 'dst', { content: 'hi' });
    expect(t.create.mock.calls[0][0].data.expires_at).toBeNull();
  });

  it('a scheduled send is stamped when it is actually sent (the timer path calls sendMessage)', async () => {
    process.env.CHAT_DISAPPEARING = 'on';
    const t = make({ type: 'direct', disappear_after_s: DAY });
    const before = Date.now();
    await t.svc.sendMessage(
      'me',
      'dst',
      { content: 'later' },
      { hash: 's1', scheduled: true },
    );
    const stamped = t.create.mock.calls[0][0].data.expires_at as Date;
    expect(stamped.getTime()).toBeGreaterThanOrEqual(before + DAY * 1000);
  });

  it('a forward of a timed message into a chat with no timer keeps the source expiry (never outlives it)', async () => {
    const src = new Date(Date.now() + 60_000);
    const t = make({ type: 'group', disappear_after_s: null }, src);
    await t.svc.forwardMessage('me', 'src', 'm1', {
      target_conversation_hash: 'dst',
    });
    expect(t.create.mock.calls[0][0].data.expires_at).toEqual(src);
  });

  it('a forward into a timed chat takes the earlier of the two', async () => {
    process.env.CHAT_DISAPPEARING = 'on';
    const t = make({ type: 'direct', disappear_after_s: DAY });
    const before = Date.now();
    await t.svc.forwardMessage('me', 'src', 'm1', {
      target_conversation_hash: 'dst',
    });
    const stamped = t.create.mock.calls[0][0].data.expires_at as Date;
    expect(stamped.getTime()).toBeGreaterThanOrEqual(before + DAY * 1000);
    const late = make(
      { type: 'direct', disappear_after_s: DAY },
      new Date(Date.now() + 5000),
    );
    await late.svc.forwardMessage('me', 'src', 'm1', {
      target_conversation_hash: 'dst',
    });
    expect(
      (late.create.mock.calls[0][0].data.expires_at as Date).getTime(),
    ).toBeLessThanOrEqual(Date.now() + 5000);
  });
});

describe('T4 response of an expired message', () => {
  it('erased: no content, no attachments, no link preview, no poll, no mentions; expires_at shown as stored', () => {
    const dto = new MessageResponseDto(
      {
        ...sourceRow(null),
        message_conent: null,
        message_key: null,
        deleted_at: NOW,
        erased_at: NOW,
        attachments: [{ id: 1, file_url: '', file_type: 'files' }],
        is_pinned: false,
        pinned_at: null,
        pinned_by: null,
      } as never,
      'http://s3',
    );
    expect(dto.content).toBeNull();
    expect(dto.attachments).toEqual([]);
    expect(dto.link_preview).toBeNull();
    expect(dto.poll).toBeNull();
    expect(dto.mentions).toEqual([]);
    expect(dto.expires_at).toBeNull();
  });
});
