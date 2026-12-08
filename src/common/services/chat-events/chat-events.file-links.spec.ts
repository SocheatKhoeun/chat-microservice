import { HttpException } from '@nestjs/common';
import { Readable } from 'node:stream';
import type { Server } from 'socket.io';
import type { PrismaService } from '../../../core/services/prisma/prisma.service';
import type { SettingService } from '../../../core/services/setting/setting.service';
import { AttachmentsService } from '../../../modules/attachments/attachments.service';
import {
  fileTicketKey,
  readFileTicket,
  signFileTicket,
} from '../../utils/file-ticket.util';
import { resignFileUrls } from '../../utils/file-ticket-resign';
import { ChatEventsService } from './chat-events.service';

/**
 * chat-file-links F1 + F2 (H's review 2026-12-08): a push carries file addresses; each socket must get addresses
 * signed for its own user and OMS session, never the sender's (F1: the sender signs out, every member's pictures
 * die), and a push made outside any request (F2: a scheduled message sent by the timer) must still open.
 */
const SECRET = 'test-secret';
const KEY = fileTicketKey(SECRET);
const PUB = 'https://chat.example.com';
const PREFIX = `${PUB}/api/v1/attachments/f/`;
const SENDER_SID = 'SenderSid_0123456789abcdef';
const MEMBER_SID = 'MemberSid_0123456789abcdef';
const ticketOf = (url: string) => url.slice(PREFIX.length).split('/')[0];

type Sock = {
  data: { user?: { id: string }; sid?: string };
  emit: jest.Mock<unknown, [string, unknown]>;
};
const sock = (id: string | undefined, sid?: string): Sock => ({
  data: id ? { user: { id }, sid } : {},
  emit: jest.fn<unknown, [string, unknown]>(),
});

function setup(sockets: Sock[]) {
  const order: string[] = [];
  for (const s of sockets)
    s.emit.mockImplementation((ev: string) =>
      order.push(`${s.data.user?.id}:${ev}`),
    );
  const roomEmit = jest.fn((ev: string) => order.push(`room:${ev}`));
  const fetchSockets = jest.fn(() => Promise.resolve(sockets));
  const server = {
    in: jest.fn(() => ({ fetchSockets })),
    to: jest.fn(() => ({ emit: roomEmit })),
  };
  const svc = new ChatEventsService();
  svc.setServer(server as unknown as Server);
  svc.setFileTicketKey(() => Promise.resolve(KEY));
  return { svc, server, roomEmit, fetchSockets, order };
}

// what messages.service builds: getFileBaseUrl(sender) + stored path (the sender's own sid, or none from the timer)
const payloadFrom = (senderSid?: string) => {
  const base = PREFIX + signFileTicket(KEY, 'sender', undefined, senderSid);
  return {
    conversation_hash: 'c1',
    content: `${base}/images/typed.png`,
    sender: { id: 'sender', avatar_url: `${base}/avatars/s.png` },
    attachments: [
      {
        file_url: `${base}/images/a.png`,
        thumb_url: `${base}/images/a.thumb.webp`,
      },
    ],
    sticker: { url: `${base}/stickers/p/1.webp` },
    preview: { url: 'https://example.org/page' },
    created_at: new Date(0),
  };
};

let envBefore: string | undefined;
beforeAll(() => {
  envBefore = process.env.CHAT_PUBLIC_URL;
  process.env.CHAT_PUBLIC_URL = PUB;
});
afterAll(() => {
  if (envBefore === undefined) delete process.env.CHAT_PUBLIC_URL;
  else process.env.CHAT_PUBLIC_URL = envBefore;
});

describe('F1: every socket of a push gets addresses of its own user and session', () => {
  it('message:new to the room: the member gets member+member sid, the sender sender+sender sid', async () => {
    const sender = sock('sender', SENDER_SID);
    const member = sock('member', MEMBER_SID);
    const { svc } = setup([sender, member]);
    const payload = payloadFrom(SENDER_SID);
    const before = JSON.stringify(payload);
    svc.broadcastToConversation(
      'c1',
      ['sender', 'member'],
      'message:new',
      payload,
    );
    await svc.idle();
    const got = member.emit.mock.calls[0][1] as ReturnType<typeof payloadFrom>;
    for (const url of [
      got.attachments[0].file_url,
      got.attachments[0].thumb_url,
      got.sender.avatar_url,
      got.sticker.url,
    ])
      expect(readFileTicket(KEY, ticketOf(url))).toEqual({
        viewer: 'member',
        sid: MEMBER_SID,
      });
    expect(got.attachments[0].file_url.endsWith('/images/a.png')).toBe(true);
    const own = sender.emit.mock.calls[0][1] as ReturnType<typeof payloadFrom>;
    expect(readFileTicket(KEY, ticketOf(own.attachments[0].file_url))).toEqual({
      viewer: 'sender',
      sid: SENDER_SID,
    });
    // typed text, other hosts and non-URL fields are left as they are; the shared payload is not changed
    expect(got.content).toBe(payload.content);
    expect(got.preview.url).toBe('https://example.org/page');
    expect(got.created_at).toEqual(new Date(0));
    expect(JSON.stringify(payload)).toBe(before);
  });

  it('the sender signs out: the URL the member was pushed still opens for the member', async () => {
    const member = sock('member', MEMBER_SID);
    const { svc } = setup([sock('sender', SENDER_SID), member]);
    svc.broadcastToConversation(
      'c1',
      ['sender', 'member'],
      'message:new',
      payloadFrom(SENDER_SID),
    );
    await svc.idle();
    const url = (member.emit.mock.calls[0][1] as ReturnType<typeof payloadFrom>)
      .attachments[0].file_url;
    const files = new AttachmentsService(
      {
        getSecret: jest.fn().mockResolvedValue(SECRET),
      } as unknown as SettingService,
      {} as unknown as PrismaService,
    );
    // only the member's session is live now
    files.sessionGate = {
      live: (_u: string, s: string | null) => Promise.resolve(s === MEMBER_SID),
    };
    jest
      .spyOn(files as never, 'mayOpen' as never)
      .mockImplementation(((u: string) =>
        Promise.resolve(u === 'member')) as never);
    const PNG = Buffer.from('89504e470d0a1a0a', 'hex');
    Object.assign(files as object, {
      initialized: true,
      bucketName: 'chat',
      s3Client: {
        statObject: jest.fn(() =>
          Promise.resolve({ size: PNG.length, etag: 'e', metaData: {} }),
        ),
        getPartialObject: jest.fn(() => Promise.resolve(Readable.from([PNG]))),
      },
    });
    const rest = url.slice(PREFIX.length);
    const t = rest.split('/')[0];
    const path = rest.slice(t.length);
    expect((await files.open(t, path, undefined)).status).toBe(200);
    // the sender's own ticket for the same file: its session ended, 404
    const senderTicket = signFileTicket(KEY, 'sender', undefined, SENDER_SID);
    const e = (await files
      .open(senderTicket, path, undefined)
      .catch((x: unknown) => x)) as HttpException;
    expect(e.getStatus()).toBe(404);
  });

  it('message:edited / pinned / forward and conversation_started to user rooms are signed per socket too', async () => {
    const member = sock('member', MEMBER_SID);
    const { svc } = setup([member]);
    svc.notifyUser('member', 'conversation:started', payloadFrom(SENDER_SID));
    svc.notifyUsers(['member'], 'message:edited', payloadFrom(SENDER_SID));
    await svc.idle();
    for (const [, p] of member.emit.mock.calls as [
      string,
      ReturnType<typeof payloadFrom>,
    ][])
      expect(readFileTicket(KEY, ticketOf(p.attachments[0].file_url))).toEqual({
        viewer: 'member',
        sid: MEMBER_SID,
      });
  });
});

describe('F2: a push from the timer (no request, no sid) still opens', () => {
  it('a scheduled message signed with "-": each member gets its own sid', async () => {
    const member = sock('member', MEMBER_SID);
    const sender = sock('sender', SENDER_SID);
    const { svc } = setup([member, sender]);
    const payload = payloadFrom(undefined);
    expect(ticketOf(payload.attachments[0].file_url).split('.')[1]).toBe('-');
    svc.broadcastToConversation(
      'c1',
      ['sender', 'member'],
      'message:new',
      payload,
    );
    await svc.idle();
    const m = member.emit.mock.calls[0][1] as ReturnType<typeof payloadFrom>;
    const s = sender.emit.mock.calls[0][1] as ReturnType<typeof payloadFrom>;
    expect(readFileTicket(KEY, ticketOf(m.attachments[0].file_url))).toEqual({
      viewer: 'member',
      sid: MEMBER_SID,
    });
    expect(readFileTicket(KEY, ticketOf(s.attachments[0].file_url))).toEqual({
      viewer: 'sender',
      sid: SENDER_SID,
    });
  });
});

describe('the push path stays fast and in order', () => {
  it('a push without a file address is one room emit (no per-socket work)', async () => {
    const { svc, roomEmit, fetchSockets } = setup([sock('member', MEMBER_SID)]);
    svc.broadcastToConversation('c1', ['member'], 'message:read', {
      conversation_hash: 'c1',
    });
    await svc.idle();
    expect(roomEmit).toHaveBeenCalledTimes(1);
    expect(fetchSockets).not.toHaveBeenCalled();
  });

  it('pushes keep their order: a plain push after a file push waits for it', async () => {
    const { svc, order } = setup([sock('member', MEMBER_SID)]);
    svc.broadcastToConversation(
      'c1',
      ['member'],
      'message:new',
      payloadFrom(SENDER_SID),
    );
    svc.broadcastToConversation('c1', ['member'], 'message:read', { c: 1 });
    await svc.idle();
    expect(order).toEqual(['member:message:new', 'room:message:read']);
  });

  it('one socket with an odd sid gets a ticket without one; the others still get theirs; a socket with no user gets nothing', async () => {
    const odd = sock('odd', 'short');
    const member = sock('member', MEMBER_SID);
    const anon = sock(undefined);
    const { svc } = setup([odd, member, anon]);
    svc.broadcastToConversation(
      'c1',
      ['odd', 'member'],
      'message:new',
      payloadFrom(SENDER_SID),
    );
    await svc.idle();
    const o = odd.emit.mock.calls[0][1] as ReturnType<typeof payloadFrom>;
    expect(readFileTicket(KEY, ticketOf(o.attachments[0].file_url))).toEqual({
      viewer: 'odd',
      sid: null,
    });
    expect(member.emit).toHaveBeenCalledTimes(1);
    expect(anon.emit).not.toHaveBeenCalled();
  });

  it('a failing key read is logged, never thrown, and later pushes still go out', async () => {
    const member = sock('member', MEMBER_SID);
    const { svc, roomEmit } = setup([member]);
    svc.setFileTicketKey(() => Promise.reject(new Error('no secret')));
    svc.broadcastToConversation(
      'c1',
      ['member'],
      'message:new',
      payloadFrom(SENDER_SID),
    );
    svc.broadcastToConversation('c1', ['member'], 'message:read', { c: 1 });
    await svc.idle();
    expect(member.emit).not.toHaveBeenCalled();
    expect(roomEmit).toHaveBeenCalledWith('message:read', { c: 1 });
  });

  it('the join replay re-signs for the joining socket', async () => {
    const member = sock('member', MEMBER_SID);
    const { svc } = setup([]);
    svc.replayTo(member, [payloadFrom(SENDER_SID)]);
    await svc.idle();
    const p = member.emit.mock.calls[0][1] as ReturnType<typeof payloadFrom>;
    expect(member.emit.mock.calls[0][0]).toBe('message:new');
    expect(readFileTicket(KEY, ticketOf(p.attachments[0].file_url))).toEqual({
      viewer: 'member',
      sid: MEMBER_SID,
    });
  });
});

describe('resignFileUrls', () => {
  it('only the URL keys, only this chat, only a well-formed ticket', () => {
    const t = signFileTicket(KEY, 'x', undefined, MEMBER_SID);
    const v = {
      file_url: `${PREFIX}not-a-ticket/images/a.png`,
      url: `https://other.example.com/api/v1/attachments/f/${signFileTicket(KEY, 'x')}/a.png`,
      avatar_url: null,
      list: [{ thumb_url: `${PREFIX}${signFileTicket(KEY, 'x')}/t.webp` }],
      caption: `${PREFIX}${signFileTicket(KEY, 'x')}/c.png`,
    };
    const out = resignFileUrls(v, PREFIX, t) as typeof v;
    expect(out.file_url).toBe(v.file_url);
    expect(out.url).toBe(v.url);
    expect(out.avatar_url).toBeNull();
    expect(out.list[0].thumb_url).toBe(`${PREFIX}${t}/t.webp`);
    expect(out.caption).toBe(v.caption);
  });
});
