import { HttpException, Logger } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import type { PrismaService } from '../../core/services/prisma/prisma.service';
import type { SettingService } from '../../core/services/setting/setting.service';
import {
  fileTicketKey,
  signFileTicket,
} from '../../common/utils/file-ticket.util';
import {
  type MessageKeyring,
  setMessageKeyringForTest,
} from '../../common/utils/message-keyring';
import { AttachmentsService } from './attachments.service';

// P1d: uploads stored encrypted; chat's download decrypts as it streams and checks access on every open.

type Obj = { body: Buffer; meta: Record<string, string> };
const store = new Map<string, Obj>();
const collect = async (s: Readable) => {
  const out: Buffer[] = [];
  for await (const c of s) out.push(c as Buffer);
  return Buffer.concat(out);
};
const fakeS3 = {
  bucketExists: jest.fn(() => Promise.resolve(true)),
  putObject: jest.fn(
    async (
      _b: string,
      name: string,
      body: Buffer | Readable,
      size: number,
      meta: Record<string, string>,
    ) => {
      const buf = Buffer.isBuffer(body) ? body : await collect(body);
      expect(buf.length).toBe(size);
      const m: Record<string, string> = {};
      for (const [k, v] of Object.entries(meta)) m[k.toLowerCase()] = v;
      store.set(name, { body: buf, meta: m });
      return {};
    },
  ),
  statObject: jest.fn((_b: string, name: string) => {
    const o = store.get(name);
    return o
      ? Promise.resolve({ size: o.body.length, metaData: o.meta })
      : Promise.reject(new Error('NoSuchKey'));
  }),
  getPartialObject: jest.fn(
    (_b: string, name: string, off: number, len: number) =>
      Promise.resolve(
        Readable.from([store.get(name)!.body.subarray(off, off + len)]),
      ),
  ),
};
jest.mock('minio', () => ({
  Client: jest.fn().mockImplementation(() => fakeS3),
}));

const SECRET = 'test-secret';
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  randomBytes(200 * 1024),
]);
const S3 = {
  s3Endpoint: 'http://127.0.0.1',
  s3AccessKey: 'a',
  s3SecretKey: 's',
  s3BucketName: 'chat',
  s3Port: 3214,
  s3UseSsl: false,
};
const kr: MessageKeyring = {
  activeId: 'k1',
  keys: new Map([['k1', randomBytes(32)]]),
};
const findFirst = jest.fn<Promise<unknown>, [{ where: unknown }]>();
const memberFindFirst = jest.fn<Promise<unknown>, [{ where: unknown }]>();

const make = (encrypt = true) => {
  const svc = new AttachmentsService(
    {
      getS3Settings: jest.fn().mockResolvedValue(S3),
      getSecret: jest.fn().mockResolvedValue(SECRET),
    } as unknown as SettingService,
    {
      message_attachments: { findFirst },
      conversation_members: { findFirst: memberFindFirst },
    } as unknown as PrismaService,
  );
  svc.scanner = { scan: () => Promise.resolve({ verdict: 'clean' }) };
  svc.unscannedAllowed = false;
  svc.encryptFiles = encrypt ? kr : null;
  svc.sessionGate = { live: () => Promise.resolve(true) }; // chat-file-links: the session part has its own spec
  return svc;
};
const ticket = (u: string) => signFileTicket(fileTicketKey(SECRET), u);
const status = async (p: Promise<unknown>) => {
  const e = (await p.catch((x: unknown) => x)) as HttpException;
  expect(e).toBeInstanceOf(HttpException);
  return [e.getStatus(), (e.getResponse() as { code: string }).code];
};

beforeAll(() => {
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
});
beforeEach(() => {
  store.clear();
  findFirst.mockReset().mockResolvedValue(null);
  memberFindFirst.mockReset().mockResolvedValue(null);
  setMessageKeyringForTest(kr);
});
afterAll(() => {
  setMessageKeyringForTest(undefined);
  jest.restoreAllMocks();
});

describe('upload with encryption on', () => {
  it('the bucket gets only ciphertext; type, name and size ride in metadata', async () => {
    const { file_url } = await make().upload(
      PNG,
      'ស្លាក.png',
      'image/png',
      'user-a',
    );
    const o = store.get(file_url)!;
    expect(o.meta['content-type']).toBe('application/octet-stream');
    expect(o.meta['chat-type']).toBe('image/png');
    expect(o.meta['chat-size']).toBe(String(PNG.length));
    expect(o.meta['chat-fek']).toMatch(/^k1\.k1\./);
    expect(o.meta['chat-disposition']).toContain('filename');
    expect(o.body.subarray(0, 4).toString()).toBe('MCF1');
    expect(o.body.includes(PNG.subarray(8, 72))).toBe(false);
  });
  it('encryption off: stored as before (plain, real type)', async () => {
    const { file_url } = await make(false).upload(
      PNG,
      'a.png',
      'image/png',
      'user-a',
    );
    expect(store.get(file_url)!.body.equals(PNG)).toBe(true);
    expect(store.get(file_url)!.meta['content-type']).toBe('image/png');
  });
});

describe('open (download)', () => {
  it('the uploader opens its own upload: decrypted, safe headers', async () => {
    const svc = make();
    const { file_url } = await svc.upload(PNG, 'a.png', 'image/png', 'user-a');
    const f = await svc.open(ticket('user-a'), file_url, undefined);
    expect(f.status).toBe(200);
    expect((await collect(f.body!)).equals(PNG)).toBe(true);
    expect(f.headers).toMatchObject({
      'Content-Type': 'image/png',
      'Content-Length': String(PNG.length),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-cache',
      'Accept-Ranges': 'bytes',
    });
    expect(f.headers['Content-Security-Policy']).toContain('sandbox');
    expect(findFirst).not.toHaveBeenCalled();
  });
  it('another user: only as a member of a conversation holding it, in a message not deleted', async () => {
    const svc = make();
    const { file_url } = await svc.upload(PNG, 'a.png', 'image/png', 'user-a');
    expect(
      await status(svc.open(ticket('user-b'), file_url, undefined)),
    ).toEqual([404, 'FILE_NOT_FOUND']);
    const where = findFirst.mock.calls[0][0].where;
    expect(where).toEqual({
      file_url,
      message: {
        deleted_at: null,
        conversation: {
          members: { some: { user_id: 'user-b', left_at: null } },
        },
      },
    });
    findFirst.mockResolvedValue({ id: 1 });
    const f = await svc.open(ticket('user-b'), file_url, undefined);
    expect((await collect(f.body!)).equals(PNG)).toBe(true);
  });
  it('chat-avatar-members-mayopen: an active member opens the group photo; a leaver or outsider gets 404', async () => {
    const svc = make();
    const { file_url } = await svc.upload(PNG, 'g.png', 'image/png', 'user-a');
    expect(
      await status(svc.open(ticket('user-b'), file_url, undefined)),
    ).toEqual([404, 'FILE_NOT_FOUND']);
    // asked only after the message check missed, for this viewer, active, and the exact stored path
    expect(memberFindFirst.mock.calls[0][0].where).toEqual({
      user_id: 'user-b',
      left_at: null,
      conversation: { avatar_url: file_url },
    });
    memberFindFirst.mockResolvedValue({ id: 7 });
    const f = await svc.open(ticket('user-b'), file_url, undefined);
    expect((await collect(f.body!)).equals(PNG)).toBe(true);
    // a file in a message is found first: no avatar lookup
    memberFindFirst.mockClear();
    findFirst.mockResolvedValue({ id: 1 });
    await svc.open(ticket('user-c'), file_url, undefined);
    expect(memberFindFirst).not.toHaveBeenCalled();
    // the uploader never needs either lookup
    findFirst.mockClear();
    await svc.open(ticket('user-a'), file_url, undefined);
    expect(findFirst).not.toHaveBeenCalled();
    expect(memberFindFirst).not.toHaveBeenCalled();
  });
  it('Range: 206 with the right bytes; a bad range is 416', async () => {
    const svc = make();
    const { file_url } = await svc.upload(PNG, 'a.png', 'image/png', 'user-a');
    const f = await svc.open(ticket('user-a'), file_url, 'bytes=70000-140000');
    expect(f.status).toBe(206);
    expect(f.headers['Content-Range']).toBe(`bytes 70000-140000/${PNG.length}`);
    expect((await collect(f.body!)).equals(PNG.subarray(70000, 140001))).toBe(
      true,
    );
    expect(
      (await svc.open(ticket('user-a'), file_url, `bytes=${PNG.length}-`))
        .status,
    ).toBe(416);
  });
  it('a bad or expired ticket, a path outside the folders, a missing object: all the same 404', async () => {
    const svc = make();
    const { file_url } = await svc.upload(PNG, 'a.png', 'image/png', 'user-a');
    const old = signFileTicket(
      fileTicketKey(SECRET),
      'user-a',
      Math.floor(Date.now() / 1000) - 3 * 3600,
    );
    for (const [t, p] of [
      ['junk', file_url],
      [old, file_url],
      [signFileTicket(fileTicketKey('other-secret'), 'user-a'), file_url],
      [ticket('user-a'), '/images/../../etc/passwd'],
      [ticket('user-a'), '/secret/x.png'],
    ])
      expect(await status(svc.open(t, p, undefined))).toEqual([
        404,
        'FILE_NOT_FOUND',
      ]);
    findFirst.mockResolvedValue({ id: 1 });
    expect(
      await status(svc.open(ticket('user-b'), '/images/none.png', undefined)),
    ).toEqual([404, 'FILE_NOT_FOUND']);
  });
  it('an older plain object is still served as stored', async () => {
    const svc = make(false);
    const { file_url } = await svc.upload(PNG, 'a.png', 'image/png', 'user-a');
    svc.encryptFiles = kr;
    const f = await svc.open(ticket('user-a'), file_url, 'bytes=0-99');
    expect(f.headers['Content-Type']).toBe('image/png');
    expect((await collect(f.body!)).equals(PNG.subarray(0, 100))).toBe(true);
  });
  it('a key id missing from the keyring: 503 FILE_KEY_UNAVAILABLE, logged by key id only', async () => {
    const svc = make();
    const { file_url } = await svc.upload(PNG, 'a.png', 'image/png', 'user-a');
    setMessageKeyringForTest({
      activeId: 'k9',
      keys: new Map([['k9', randomBytes(32)]]),
    });
    expect(
      await status(svc.open(ticket('user-a'), file_url, undefined)),
    ).toEqual([503, 'FILE_KEY_UNAVAILABLE']);
    const logged = JSON.stringify(
      (Logger.prototype.error as jest.Mock).mock.calls,
    );
    expect(logged).toContain('k1');
    expect(logged).not.toContain(store.get(file_url)!.meta['chat-fek']);
  });
});
