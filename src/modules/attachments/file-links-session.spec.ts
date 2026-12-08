import { HttpException, Logger } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import { Readable } from 'node:stream';
import { lastValueFrom, of } from 'rxjs';
import type { PrismaService } from '../../core/services/prisma/prisma.service';
import { SettingService } from '../../core/services/setting/setting.service';
import {
  fileTicketKey,
  readFileTicket,
  signFileTicket,
  verifyFileTicket,
} from '../../common/utils/file-ticket.util';
import {
  fileTicketSession,
  type FileTicketRequest,
  FileTicketSessionInterceptor,
} from '../../common/utils/file-ticket-session';
import { FileSessionGate } from '../../common/services/session-check/file-session-gate';
import type { SessionCheckResult } from '../../common/services/session-check/session-check.service';
import { setMessageKeyringForTest } from '../../common/utils/message-keyring';
import { AttachmentsService } from './attachments.service';

/**
 * chat-file-links (PM Yes 2026-12-08, J's proof in pm-review/chat-file-links/proof.md): a copied chat file address opened
 * for anyone, also after its owner signed out (the ticket named only the viewer and an end 1-2 h away).
 *   1. The ticket carries the session sid inside the HMAC; open() asks the session check whether that session is live
 *      (60 s cache per sid), so an address stops at most a minute after its owner signs out.
 *   2. Ticket windows of 15 min (a copied address works 15-30 min, not 1-2 h); the same URL within a window.
 */
const SID = 'sid_abcdefghijklmnop0123';
const SID2 = 'sid_zyxwvutsrqponmlk9876';
const key = fileTicketKey('service-secret');
const now = 1_800_000_100; // not on a window edge

describe('file ticket v2: the session inside the HMAC, 15 min windows', () => {
  it('names the viewer and the session; same within a window; lasts 15-30 min', () => {
    const t = signFileTicket(key, 'officer-1', now, SID);
    expect(readFileTicket(key, t, now)).toEqual({
      viewer: 'officer-1',
      sid: SID,
    });
    expect(verifyFileTicket(key, t, now)).toBe('officer-1');
    expect(signFileTicket(key, 'officer-1', now + 10, SID)).toBe(t);
    expect(readFileTicket(key, t, now + 14 * 60)).not.toBeNull();
    expect(readFileTicket(key, t, now + 31 * 60)).toBeNull();
    const end = parseInt(t.split('.')[2], 36);
    expect(end - now).toBeGreaterThanOrEqual(15 * 60);
    expect(end - now).toBeLessThanOrEqual(30 * 60);
  });

  it('a session swapped in the address, or one taken out, is refused', () => {
    const t = signFileTicket(key, 'officer-1', now, SID);
    const [v, , e, m] = t.split('.');
    expect(readFileTicket(key, `${v}.${SID2}.${e}.${m}`, now)).toBeNull();
    expect(readFileTicket(key, `${v}.-.${e}.${m}`, now)).toBeNull();
    expect(readFileTicket(key, `${v}.${e}.${m}`, now)).toBeNull();
  });

  it('no session: the ticket says so (sid null), and a short or odd sid part is junk', () => {
    const t = signFileTicket(key, 'officer-1', now);
    expect(readFileTicket(key, t, now)).toEqual({
      viewer: 'officer-1',
      sid: null,
    });
    const [v, , e, m] = t.split('.');
    for (const s of ['abc', 'a.b', 'x'.repeat(129)])
      expect(readFileTicket(key, `${v}.${s}.${e}.${m}`, now)).toBeNull();
    expect(() => signFileTicket(key, 'officer-1', now, 'short')).toThrow();
  });

  it('a ticket of the old form (viewer.expiry.mac) no longer opens', () => {
    const t = signFileTicket(key, 'officer-1', now, SID);
    const [v, , e, m] = t.split('.');
    expect(verifyFileTicket(key, `${v}.${e}.${m}`, now)).toBeNull();
  });
});

describe('FileSessionGate: the session check, 60 s per sid', () => {
  const gate = (answers: SessionCheckResult[]) => {
    const check = jest.fn(() => Promise.resolve(answers.shift() ?? 'active'));
    let t = 1_000_000;
    const g = new FileSessionGate({ check } as never);
    g.now = () => t;
    return { g, check, tick: (ms: number) => (t += ms) };
  };

  it('a live session is asked once a minute, not on every picture', async () => {
    const { g, check, tick } = gate(['active', 'revoked']);
    expect(await g.live('u1', SID)).toBe(true);
    tick(30_000);
    expect(await g.live('u1', SID)).toBe(true);
    expect(check).toHaveBeenCalledTimes(1);
    tick(31_000);
    expect(await g.live('u1', SID)).toBe(false);
    expect(check).toHaveBeenCalledTimes(2);
    expect(check).toHaveBeenLastCalledWith('u1', SID);
  });

  it('a signed-out session stays refused for the minute; another sid is asked on its own', async () => {
    const { g, check } = gate(['revoked', 'active']);
    expect(await g.live('u1', SID)).toBe(false);
    expect(await g.live('u1', SID)).toBe(false);
    expect(await g.live('u1', SID2)).toBe(true);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('the cache is per user and sid: the same sid of another user is asked again', async () => {
    const { g, check } = gate(['active', 'revoked']);
    expect(await g.live('u1', SID)).toBe(true);
    expect(await g.live('u2', SID)).toBe(false);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('an unreachable check refuses and is not kept (the next open asks again)', async () => {
    const { g, check } = gate(['unavailable', 'active']);
    expect(await g.live('u1', SID)).toBe(false);
    expect(await g.live('u1', SID)).toBe(true);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('no sid: the check decides (refused unless it is switched off on a dev stack)', async () => {
    const { g, check } = gate(['no_sid']);
    expect(await g.live('u1', null)).toBe(false);
    expect(check).toHaveBeenCalledWith('u1', undefined);
  });

  it('the cache is bounded', async () => {
    const { g } = gate([]);
    for (let i = 0; i < 12_000; i++)
      await g.live('u1', `sid_${String(i).padStart(16, '0')}`);
    expect(g.size()).toBeLessThanOrEqual(10_000);
  });
});

describe('open(): the address stops when its session ends', () => {
  const SECRET = 'test-secret';
  const make = (live: boolean | ((u: string, s: string | null) => boolean)) => {
    const svc = new AttachmentsService(
      {
        getS3Settings: jest.fn(),
        getSecret: jest.fn().mockResolvedValue(SECRET),
      } as unknown as SettingService,
      {
        message_attachments: { findFirst: jest.fn().mockResolvedValue(null) },
        conversation_members: { findFirst: jest.fn().mockResolvedValue(null) },
      } as unknown as PrismaService,
    );
    const liveFn = jest.fn((u: string, s: string | null) =>
      Promise.resolve(typeof live === 'function' ? live(u, s) : live),
    );
    svc.sessionGate = { live: liveFn };
    const mayOpen = jest
      .spyOn(svc as never, 'mayOpen' as never)
      .mockResolvedValue(true as never);
    return { svc, liveFn, mayOpen };
  };
  const status = async (p: Promise<unknown>) => {
    const e = (await p.catch((x: unknown) => x)) as HttpException;
    expect(e).toBeInstanceOf(HttpException);
    return [e.getStatus(), (e.getResponse() as { code: string }).code];
  };
  beforeAll(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    setMessageKeyringForTest(undefined);
  });
  afterAll(() => jest.restoreAllMocks());

  it('a ticket whose session ended: the same 404 as any refusal, before any access read', async () => {
    const { svc, liveFn, mayOpen } = make(false);
    const t = signFileTicket(fileTicketKey(SECRET), 'user-a', undefined, SID);
    expect(await status(svc.open(t, '/images/a.png', undefined))).toEqual([
      404,
      'FILE_NOT_FOUND',
    ]);
    expect(liveFn).toHaveBeenCalledWith('user-a', SID);
    expect(mayOpen).not.toHaveBeenCalled();
  });

  it('a live session goes on to the access check', async () => {
    const { svc, liveFn, mayOpen } = make(true);
    mayOpen.mockResolvedValue(false as never);
    const t = signFileTicket(fileTicketKey(SECRET), 'user-a', undefined, SID);
    expect(await status(svc.open(t, '/images/a.png', undefined))).toEqual([
      404,
      'FILE_NOT_FOUND',
    ]);
    expect(liveFn).toHaveBeenCalledWith('user-a', SID);
    expect(mayOpen).toHaveBeenCalledWith('user-a', '/images/a.png');
  });

  it('a sticker admin ticket (no chat session; the api checked the web session) opens without the check', async () => {
    const { svc, liveFn, mayOpen } = make(false);
    mayOpen.mockResolvedValue(false as never);
    const t = signFileTicket(fileTicketKey(SECRET), '~sticker-admin:oms');
    await status(svc.open(t, '/stickers/a.png', undefined));
    expect(liveFn).not.toHaveBeenCalled();
    expect(mayOpen).toHaveBeenCalled();
  });
});

describe('the addresses a request hands out carry its own session', () => {
  const pub = process.env.CHAT_PUBLIC_URL;
  beforeAll(() => (process.env.CHAT_PUBLIC_URL = 'https://chat.example.com'));
  afterAll(() => (process.env.CHAT_PUBLIC_URL = pub));
  const settings = () => {
    const s = new SettingService({} as never);
    jest.spyOn(s, 'getSecret').mockResolvedValue('service-secret');
    return s;
  };
  const sidOf = (url: string) => {
    const t = url.split('/api/v1/attachments/f/')[1];
    return readFileTicket(fileTicketKey('service-secret'), t)?.sid;
  };

  it('getFileBaseUrl signs the sid of the request when the viewer is the requester', async () => {
    const url = await fileTicketSession.run(
      { userId: () => 'user-a', sid: () => SID },
      () => settings().getFileBaseUrl('user-a'),
    );
    expect(sidOf(url)).toBe(SID);
  });

  it('never the session of somebody else, and none outside a request', async () => {
    const other = await fileTicketSession.run(
      { userId: () => 'user-a', sid: () => SID },
      () => settings().getFileBaseUrl('user-b'),
    );
    expect(sidOf(other)).toBeNull();
    expect(sidOf(await settings().getFileBaseUrl('user-a'))).toBeNull();
  });

  const run = async (ctx: Partial<ExecutionContext>) => {
    const icpt = new FileTicketSessionInterceptor();
    const seen = (await lastValueFrom(
      icpt.intercept(ctx as ExecutionContext, {
        handle: () => of(fileTicketSession.getStore()),
      }),
    )) as FileTicketRequest | undefined;
    return seen ? { user: seen.userId(), sid: seen.sid() } : null;
  };

  it('the interceptor reads the REST token (after the guard) and the socket of a gateway call', async () => {
    expect(
      await run({
        getType: () => 'http' as never,
        switchToHttp: () =>
          ({
            getRequest: () => ({ token: { sid: SID }, user: { id: 'user-a' } }),
          }) as never,
      }),
    ).toEqual({ user: 'user-a', sid: SID });
    expect(
      await run({
        getType: () => 'ws' as never,
        switchToWs: () =>
          ({
            getClient: () => ({ data: { sid: SID2, user: { id: 'user-b' } } }),
          }) as never,
      }),
    ).toEqual({ user: 'user-b', sid: SID2 });
  });
});

describe('item 44 for chat files: "private, no-cache" + ETag, a 304 only after every check', () => {
  const SECRET = 'test-secret';
  const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const build = (allowed: Set<string>, liveSids: Set<string>) => {
    const svc = new AttachmentsService(
      {
        getSecret: jest.fn().mockResolvedValue(SECRET),
        getS3Settings: jest.fn(),
      } as unknown as SettingService,
      {} as unknown as PrismaService,
    );
    svc.sessionGate = {
      live: (_u: string, s: string | null) =>
        Promise.resolve(!!s && liveSids.has(s)),
    };
    jest
      .spyOn(svc as never, 'mayOpen' as never)
      .mockImplementation(((u: string) =>
        Promise.resolve(allowed.has(u))) as never);
    const getPartialObject = jest.fn(() =>
      Promise.resolve(Readable.from([PNG])),
    );
    Object.assign(svc as object, {
      initialized: true,
      bucketName: 'chat',
      s3Client: {
        statObject: jest.fn(() =>
          Promise.resolve({
            size: PNG.length,
            etag: 'abc',
            metaData: { 'content-type': 'image/png' },
          }),
        ),
        getPartialObject,
      },
    });
    return { svc, getPartialObject };
  };
  const tk = (u: string, sid: string) =>
    signFileTicket(fileTicketKey(SECRET), u, undefined, sid);
  const code = async (p: Promise<unknown>) => {
    const e = (await p.catch((x: unknown) => x)) as HttpException;
    return e instanceof HttpException
      ? e.getStatus()
      : (e as { status: number }).status;
  };

  it('an open answers private, no-cache with an ETag; the same ETag back is a 304 without reading the object', async () => {
    const { svc, getPartialObject } = build(
      new Set(['user-a']),
      new Set([SID]),
    );
    const f = await svc.open(tk('user-a', SID), '/images/a.png', undefined);
    expect(f.status).toBe(200);
    expect(f.headers['Cache-Control']).toBe('private, no-cache');
    expect(f.headers.ETag).toMatch(/^W\/"[A-Za-z0-9_-]{32}"$/);
    expect(getPartialObject).toHaveBeenCalledTimes(1);
    const again = await svc.open(
      tk('user-a', SID),
      '/images/a.png',
      undefined,
      f.headers.ETag,
    );
    expect(again.status).toBe(304);
    expect(again.body).toBeNull();
    expect(again.headers).toEqual({
      ETag: f.headers.ETag,
      'Cache-Control': 'private, no-cache',
    });
    expect(getPartialObject).toHaveBeenCalledTimes(1);
  });

  it('the next account in the same browser (its cached copy and ETag): 404, never a 304', async () => {
    const { svc } = build(new Set(['user-a']), new Set([SID, SID2]));
    const f = await svc.open(tk('user-a', SID), '/images/a.png', undefined);
    // the same address after user-a signed out: the browser revalidates with its ETag
    const ended = build(new Set(['user-a']), new Set([SID2])).svc;
    expect(
      await code(
        ended.open(
          tk('user-a', SID),
          '/images/a.png',
          undefined,
          f.headers.ETag,
        ),
      ),
    ).toBe(404);
    // user-b signs in on the same browser and gets the address (or a cached copy): its own ticket, no access
    expect(
      await code(
        svc.open(
          tk('user-b', SID2),
          '/images/a.png',
          undefined,
          f.headers.ETag,
        ),
      ),
    ).toBe(404);
  });

  it('a stale or foreign ETag gets the file again; "*" and a list are understood', async () => {
    const { svc } = build(new Set(['user-a']), new Set([SID]));
    const f = await svc.open(tk('user-a', SID), '/images/a.png', undefined);
    expect(
      (
        await svc.open(
          tk('user-a', SID),
          '/images/a.png',
          undefined,
          'W/"other"',
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await svc.open(
          tk('user-a', SID),
          '/images/a.png',
          undefined,
          `"x", ${f.headers.ETag}`,
        )
      ).status,
    ).toBe(304);
    expect(
      (await svc.open(tk('user-a', SID), '/images/a.png', undefined, '*'))
        .status,
    ).toBe(304);
  });
});
