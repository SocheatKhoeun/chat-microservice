/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/require-await */
import { HttpException } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { MessagesService } from './messages.service';
import {
  ForwardMessageDto,
  MessageResponseDto,
  QUOTE_MAX_LENGTH,
  SendMessageDto,
  quoteIn,
} from './messages.model';
import { WsSendMessageDto } from '../chat/chat.model';
import { validateDto } from '../../common/utils/validate-dto.util';
import { encryptMessageContent } from '../../common/utils/message-crypto.util';
import { setMessageKeyringForTest } from '../../common/utils/message-keyring';

// P3b (messages-telegram, G's server order 2026-12-05): B2 a reply may quote a range of the replied message's text
// (stored as offset/length only, checked against the current text on send and on read); B4 forward may hide the
// original sender (a copy as the forwarder's own message). Old calls are unchanged.

const TEXT = 'Meeting at 9 👍 in room 2';
beforeAll(() =>
  setMessageKeyringForTest({
    activeId: 'k1',
    keys: new Map([['k1', randomBytes(32)]]),
  }),
);
afterAll(() => setMessageKeyringForTest(undefined));

const base = {
  conversation_id: 7,
  sender_id: 'other',
  type: 'text',
  topic_id: null,
  deleted_at: null,
  edited_at: null,
  is_pinned: false,
  pinned_at: null,
  pinned_by: null,
  original_sender_id: null,
  replied_message_id: null,
  created_at: new Date(),
  updated_at: new Date(),
};

function make(replied: Record<string, unknown> | null = null) {
  const repliedRow = replied ?? {
    ...base,
    id: 5,
    hash: 'r1',
    ...encryptMessageContent(TEXT),
  };
  const create = jest.fn(async ({ data }: any) => ({
    ...base,
    id: 9,
    hash: data.hash,
    sender_id: data.sender_id,
    message_conent: data.message_conent ?? null,
    message_key: data.message_key ?? null,
    replied_message_id: data.replied_message_id ?? null,
    replied_message: data.replied_message_id ? repliedRow : null,
    quote_offset: data.quote_offset ?? null,
    quote_length: data.quote_length ?? null,
    original_sender_id: data.original_sender_id ?? null,
    attachments: [],
    reactions: [],
    reads: [],
    deliveries: [],
    mentions: [],
  }));
  const prisma = {
    messages: { create, findUnique: jest.fn(async () => repliedRow) },
  };
  const svc = new MessagesService(
    prisma as never,
    { getFileBaseUrl: jest.fn().mockResolvedValue('http://s3') } as never,
    {
      assertNotPendingRequester: jest.fn(),
      assertMembership: jest.fn().mockResolvedValue({
        id: 7,
        hash: 'c',
        type: 'group',
        members: [
          { user_id: 'me', left_at: null, role: 'member' },
          { user_id: 'other', left_at: null, role: 'member' },
        ],
      }),
    } as never,
    {
      notifyUsers: jest.fn(),
      broadcastToConversation: jest.fn(),
      safeBroadcast: (fn: () => void) => fn(),
    } as never,
    { assertNotBlocked: jest.fn() } as never,
    { send: jest.fn() } as never,
  );
  return { svc, create, prisma };
}
const code = async (p: Promise<unknown>) => {
  const e = (await p.catch((x: unknown) => x)) as HttpException;
  expect(e).toBeInstanceOf(HttpException);
  return [e.getStatus(), (e.getResponse() as { code?: string }).code];
};
const reply = (svc: MessagesService, quote?: unknown, extra = {}) =>
  svc.sendMessage('me', 'c', {
    content: 'ok',
    replied_message_hash: 'r1',
    ...(quote === undefined ? {} : { quote }),
    ...extra,
  } as never);

describe('quoteIn', () => {
  it('a range inside the text that splits no emoji; anything else is null', () => {
    const at = TEXT.indexOf('👍'); // 2 UTF-16 units
    expect(quoteIn(TEXT, 0, 7)).toEqual({ offset: 0, length: 7 });
    expect(quoteIn(TEXT, at, 2)).toEqual({ offset: at, length: 2 });
    expect(quoteIn(TEXT, 0, TEXT.length)).toEqual({
      offset: 0,
      length: TEXT.length,
    });
    expect(quoteIn(TEXT, at + 1, 2)).toBeNull(); // starts inside the emoji
    expect(quoteIn(TEXT, at, 1)).toBeNull(); // ends inside it
    expect(quoteIn(TEXT, 0, TEXT.length + 1)).toBeNull();
    expect(quoteIn(TEXT, -1, 2)).toBeNull();
    expect(quoteIn(TEXT, 0, 0)).toBeNull();
    expect(quoteIn(TEXT, 0.5, 2)).toBeNull();
    expect(quoteIn('x'.repeat(2000), 0, QUOTE_MAX_LENGTH + 1)).toBeNull();
    expect(quoteIn(null, 0, 1)).toBeNull();
    expect(quoteIn(TEXT, null, null)).toBeNull();
  });
});

describe('B2 quote on reply', () => {
  it('stores offset/length only (never the text) and answers the quote', async () => {
    const t = make();
    const r = await reply(t.svc, { offset: 0, length: 7 });
    const data = t.create.mock.calls[0][0].data;
    expect(data.quote_offset).toBe(0);
    expect(data.quote_length).toBe(7);
    expect(JSON.stringify(data)).not.toContain('Meeting');
    expect(r.quote).toEqual({ offset: 0, length: 7 });
    expect(
      r.replied_message?.content?.slice(
        r.quote!.offset,
        r.quote!.offset + r.quote!.length,
      ),
    ).toBe('Meeting');
  });

  it('no quote: no quote columns, quote null (old shape plus a null field)', async () => {
    const t = make();
    const r = await reply(t.svc);
    expect(t.create.mock.calls[0][0].data).not.toHaveProperty('quote_offset');
    expect(r.quote).toBeNull();
  });

  it('refused (400 QUOTE_INVALID): outside the text, splitting an emoji, without a reply, or on a deleted message', async () => {
    expect(await code(reply(make().svc, { offset: 20, length: 50 }))).toEqual([
      400,
      'QUOTE_INVALID',
    ]);
    const at = TEXT.indexOf('👍');
    expect(
      await code(reply(make().svc, { offset: at + 1, length: 1 })),
    ).toEqual([400, 'QUOTE_INVALID']);
    const t = make();
    expect(
      await code(
        t.svc.sendMessage('me', 'c', {
          content: 'ok',
          quote: { offset: 0, length: 1 },
        }),
      ),
    ).toEqual([400, 'QUOTE_INVALID']);
    const del = make({
      ...base,
      id: 5,
      hash: 'r1',
      message_conent: null,
      message_key: null,
      deleted_at: new Date(),
    });
    expect(await code(reply(del.svc, { offset: 0, length: 1 }))).toEqual([
      400,
      'QUOTE_INVALID',
    ]);
    expect(t.create).not.toHaveBeenCalled();
  });

  it('read: a later edit or delete of the replied message drops the quote (null), never a wrong slice', () => {
    const row = (content: string | null) => ({
      ...base,
      id: 9,
      hash: 'm9',
      message_conent: null,
      message_key: null,
      quote_offset: 11,
      quote_length: 10,
      replied_message: {
        ...base,
        id: 5,
        hash: 'r1',
        ...(content === null
          ? { message_conent: null, message_key: null }
          : encryptMessageContent(content)),
      },
    });
    expect(
      new MessageResponseDto(row('Meeting at 9 👍 in room 2') as never, '')
        .quote,
    ).toEqual({
      offset: 11,
      length: 10,
    });
    expect(new MessageResponseDto(row('short') as never, '').quote).toBeNull();
    expect(new MessageResponseDto(row(null) as never, '').quote).toBeNull();
  });

  it('input bounds on REST and socket: integers, offset 0-5000, length 1-1024', async () => {
    const ok = {
      content: 'x',
      replied_message_hash: 'r',
      quote: { offset: 0, length: 1 },
    };
    await expect(validateDto(SendMessageDto, ok)).resolves.toBeTruthy();
    for (const quote of [
      { offset: -1, length: 1 },
      { offset: 0, length: 0 },
      { offset: 0, length: 1025 },
      { offset: 5001, length: 1 },
      { offset: '0', length: 1 },
      { offset: 1.5, length: 1 },
      { offset: 0 },
    ])
      await expect(
        validateDto(SendMessageDto, { ...ok, quote }),
      ).rejects.toThrow();
    const ws = { conversation_hash: 'c', body: 'x', replied_message_hash: 'r' };
    await expect(
      validateDto(WsSendMessageDto, { ...ws, quote: { offset: 0, length: 2 } }),
    ).resolves.toBeTruthy();
    await expect(
      validateDto(WsSendMessageDto, { ...ws, quote: { offset: 0, length: 0 } }),
    ).rejects.toThrow();
  });
});

describe('B4 forward hiding the sender', () => {
  const fwd = (t: ReturnType<typeof make>, hide?: boolean) =>
    t.svc.forwardMessage('me', 'c', 'r1', {
      target_conversation_hash: 'c',
      ...(hide === undefined ? {} : { hide_sender: hide }),
    });
  const srcRow = (over = {}) =>
    make({
      ...base,
      id: 5,
      hash: 'r1',
      ...encryptMessageContent(TEXT),
      attachments: [],
      reactions: [],
      reads: [],
      deliveries: [],
      mentions: [],
      replied_message: null,
      ...over,
    });

  it('as before: credits the original sender (is_forwarded)', async () => {
    const t = srcRow();
    const r = await fwd(t);
    expect(t.create.mock.calls[0][0].data.original_sender_id).toBe('other');
    expect(r.is_forwarded).toBe(true);
    expect(r.original_sender_id).toBe('other');
  });

  it('hide_sender: a copy as my own message, no original sender, same content', async () => {
    const t = srcRow();
    const r = await fwd(t, true);
    expect(t.create.mock.calls[0][0].data.original_sender_id).toBeNull();
    expect(r.is_forwarded).toBe(false);
    expect(r.original_sender_id).toBeNull();
    expect(r.sender_id).toBe('me');
    expect(r.content).toBe(TEXT);
  });

  it('hide_sender on a forward of a forward hides the first sender too', async () => {
    const t = srcRow({ original_sender_id: 'first' });
    await fwd(t, true);
    expect(t.create.mock.calls[0][0].data.original_sender_id).toBeNull();
    const u = srcRow({ original_sender_id: 'first' });
    await fwd(u, false);
    expect(u.create.mock.calls[0][0].data.original_sender_id).toBe('first');
  });

  it('input: hide_sender must be a boolean', async () => {
    await expect(
      validateDto(ForwardMessageDto, {
        target_conversation_hash: 'c',
        hide_sender: true,
      }),
    ).resolves.toBeTruthy();
    await expect(
      validateDto(ForwardMessageDto, {
        target_conversation_hash: 'c',
        hide_sender: 'yes',
      }),
    ).rejects.toThrow();
  });
});
