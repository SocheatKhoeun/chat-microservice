/* eslint-disable @typescript-eslint/require-await */
import { HttpException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  CONTACT_FALLBACK,
  ContactCardController,
  contactCardEnabled,
} from './contact-card.controller';
import {
  MessageResponseDto,
  SendMessageDto,
  ServerSendContactDto,
} from './messages.model';

// the guard imports by the 'src/' path the unit jest config does not map; the route's guard is checked live
jest.mock('../../common/guards/oauth/oauth.guard', () => ({
  OauthGuard: class {},
}));

const client = { id: 3 } as never;

function make(senderClient: number | null = 3) {
  const sendMessage = jest.fn(async () => ({ id: 1 }));
  const findUnique = jest.fn(async () =>
    senderClient === null ? null : { oauth_client_id: senderClient },
  );
  const ctl = new ContactCardController(
    { sendMessage } as never,
    { users: { findUnique } } as never,
  );
  return { ctl, sendMessage, findUnique };
}

const status = async (p: Promise<unknown>) => {
  const e = await p.then(
    () => null,
    (x: unknown) => x,
  );
  if (!(e instanceof HttpException)) throw new Error('not an HttpException');
  return e.getStatus();
};

const env0 = process.env.CHAT_CONTACT_CARD;
afterEach(() => {
  if (env0 === undefined) delete process.env.CHAT_CONTACT_CARD;
  else process.env.CHAT_CONTACT_CARD = env0;
});

const dto = { sender_id: 'u1', contact_user_id: 'o9' };

describe('P3j B25 contact card (chat)', () => {
  it('flag: only CHAT_CONTACT_CARD=on turns it on (default off)', () => {
    expect(contactCardEnabled({})).toBe(false);
    expect(contactCardEnabled({ CHAT_CONTACT_CARD: 'off' })).toBe(false);
    expect(contactCardEnabled({ CHAT_CONTACT_CARD: '1' })).toBe(false);
    expect(contactCardEnabled({ CHAT_CONTACT_CARD: ' ON ' })).toBe(true);
  });

  it('off: 404 before any read or send', async () => {
    delete process.env.CHAT_CONTACT_CARD;
    const t = make();
    expect(await status(t.ctl.share(client, 'c', dto))).toBe(404);
    expect(t.findUnique).not.toHaveBeenCalled();
    expect(t.sendMessage).not.toHaveBeenCalled();
  });

  it('on: sends through the normal send path as the sender, storing only the contact id', async () => {
    process.env.CHAT_CONTACT_CARD = 'on';
    const t = make();
    await t.ctl.share(client, 'c', dto);
    expect(t.sendMessage).toHaveBeenCalledWith(
      'u1',
      'c',
      { content: CONTACT_FALLBACK },
      { contactUserId: 'o9' },
    );
  });

  it('a sender of another client, or unknown: 404, nothing sent', async () => {
    process.env.CHAT_CONTACT_CARD = 'on';
    for (const other of [4, null]) {
      const t = make(other);
      expect(await status(t.ctl.share(client, 'c', dto))).toBe(404);
      expect(t.sendMessage).not.toHaveBeenCalled();
    }
  });

  it('body: both ids required strings of at most 255', async () => {
    const errs = async (v: object) =>
      (await validate(plainToInstance(ServerSendContactDto, v)))
        .map((e) => e.property)
        .sort();
    expect(await errs(dto)).toEqual([]);
    expect(await errs({})).toEqual(['contact_user_id', 'sender_id']);
    expect(await errs({ ...dto, contact_user_id: 'x'.repeat(256) })).toEqual([
      'contact_user_id',
    ]);
    expect(await errs({ ...dto, sender_id: 5 })).toEqual(['sender_id']);
  });

  it('a user-token send has no contact field (it is never read from a client)', () => {
    const d = plainToInstance(SendMessageDto, {
      content: 'x',
      contact_user_id: 'o9',
    });
    expect(Object.keys(new SendMessageDto())).not.toContain('contact_user_id');
    expect(d).toBeInstanceOf(SendMessageDto);
  });

  it('the answer carries contact {user_id} only, and null once deleted or for a normal message', () => {
    const base = {
      id: 1,
      hash: 'm',
      conversation_id: 7,
      sender_id: 'u1',
      type: 'text',
      message_conent: null,
      message_key: null,
      replied_message_id: null,
      edited_at: null,
      deleted_at: null as Date | null,
      is_pinned: false,
      pinned_at: null,
      pinned_by: null,
      original_sender_id: null,
      topic_id: null,
      created_at: new Date(),
    } as const;
    const m = (over: object) =>
      new MessageResponseDto({ ...base, ...over }, '');
    expect(m({ contact_user_id: 'o9' }).contact).toEqual({ user_id: 'o9' });
    expect(m({}).contact).toBeNull();
    expect(
      m({ contact_user_id: 'o9', deleted_at: new Date() }).contact,
    ).toBeNull();
  });
});
