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
import {
  signUploadPath,
  uploadProofKey,
} from '../../common/utils/upload-proof.util';
import { MessagesService } from '../messages/messages.service';
import { AttachmentsService } from './attachments.service';

// C4: a PDF upload gets a server-made page-1 preview stored next to it (sealed like the file); the message gets
// thumb_url + width/height from storage on send, never from the client; the preview opens exactly when the file does.

type Obj = { body: Buffer; meta: Record<string, string> };
const store = new Map<string, Obj>();
let failPut: (name: string) => boolean = () => false;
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
      _size: number,
      meta: Record<string, string>,
    ) => {
      if (failPut(name)) throw new Error('storage down');
      const buf = Buffer.isBuffer(body) ? body : await collect(body);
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
const PDF = Buffer.concat([Buffer.from('%PDF-1.7\n'), randomBytes(4 * 1024)]);
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  randomBytes(1024),
]);
const WEBP = Buffer.concat([
  Buffer.from('RIFF'),
  Buffer.alloc(4),
  Buffer.from('WEBP'),
  randomBytes(300),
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
const findFirst = jest.fn<
  Promise<unknown>,
  [{ where: { file_url: string } }]
>();
// chat-avatar-members-mayopen: mayOpen also asks whether the viewer is an active member of a conversation whose
// avatar_url is this file
const memberFindFirst = jest.fn<
  Promise<unknown>,
  [{ where: Record<string, unknown> }]
>();
const settings = {
  getS3Settings: jest.fn().mockResolvedValue(S3),
  getSecret: jest.fn().mockResolvedValue(SECRET),
  getS3PublicUrl: jest.fn().mockResolvedValue('http://s3'),
  getFileBaseUrl: jest.fn().mockResolvedValue('http://s3'),
} as unknown as SettingService;

const render = jest.fn();
const make = (encrypt = true) => {
  const svc = new AttachmentsService(settings, {
    message_attachments: { findFirst },
    conversation_members: { findFirst: memberFindFirst },
  } as unknown as PrismaService);
  svc.scanner = { scan: () => Promise.resolve({ verdict: 'clean' }) };
  svc.unscannedAllowed = false;
  svc.encryptFiles = encrypt ? kr : null;
  svc.sessionGate = { live: () => Promise.resolve(true) }; // chat-file-links: own spec
  svc.thumbnailer = { render };
  return svc;
};
const ticket = (u: string) => signFileTicket(fileTicketKey(SECRET), u);
const body = async (p: ReturnType<AttachmentsService['open']>) => {
  const f = await p;
  return collect(f.body!);
};
const status = async (p: Promise<unknown>) => {
  const e = (await p.catch((x: unknown) => x)) as HttpException;
  expect(e).toBeInstanceOf(HttpException);
  return e.getStatus();
};

beforeAll(() => {
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
});
beforeEach(() => {
  store.clear();
  failPut = () => false;
  findFirst.mockReset().mockResolvedValue(null);
  memberFindFirst.mockReset().mockResolvedValue(null);
  render
    .mockReset()
    .mockResolvedValue({ width: 453, height: 640, pages: 3, image: WEBP });
  setMessageKeyringForTest(kr);
});
afterAll(() => {
  setMessageKeyringForTest(undefined);
  jest.restoreAllMocks();
});

describe('C4 upload: a PDF gets a page-1 preview', () => {
  it('answers thumb_url (next to the file), width and height; the preview is stored sealed', async () => {
    const r = await make().upload(PDF, 'report.pdf', 'application/pdf', 'u-a');
    expect(render).toHaveBeenCalledTimes(1);
    expect(r).toEqual({
      file_url: r.file_url,
      file_type: 'file',
      thumb_url: `${r.file_url}.thumb.webp`,
      width: 453,
      height: 640,
    });
    const t = store.get(r.thumb_url!)!;
    expect(t.meta['content-type']).toBe('application/octet-stream');
    expect(t.meta['chat-type']).toBe('image/webp');
    expect(t.meta['chat-w']).toBe('453');
    expect(t.meta['chat-h']).toBe('640');
    expect(t.meta['chat-fek']).toMatch(/^k1\./);
    expect(t.body.subarray(0, 4).toString()).toBe('MCF1');
    expect(t.body.includes(WEBP.subarray(12, 76))).toBe(false);
  });

  it('encryption off: the preview is stored plain as image/webp', async () => {
    const r = await make(false).upload(PDF, 'a.pdf', 'application/pdf', 'u-a');
    const t = store.get(r.thumb_url!)!;
    expect(t.body.equals(WEBP)).toBe(true);
    expect(t.meta['content-type']).toBe('image/webp');
  });

  it('an image or other file is not rendered and has no preview fields (old contract)', async () => {
    const r = await make().upload(PNG, 'a.png', 'image/png', 'u-a');
    expect(render).not.toHaveBeenCalled();
    // as sent on the wire (undefined fields are not serialized)
    expect(Object.keys(JSON.parse(JSON.stringify(r)) as object).sort()).toEqual(
      ['file_type', 'file_url'],
    );
  });

  it('no preview (renderer null or throws, or storing it fails): the upload still succeeds without one', async () => {
    render.mockResolvedValueOnce(null);
    let r = await make().upload(PDF, 'a.pdf', 'application/pdf', 'u-a');
    expect(r.thumb_url).toBeUndefined();
    render.mockRejectedValueOnce(new Error('boom'));
    r = await make().upload(PDF, 'a.pdf', 'application/pdf', 'u-a');
    expect(r.thumb_url).toBeUndefined();
    failPut = (n) => n.endsWith('.thumb.webp');
    r = await make().upload(PDF, 'a.pdf', 'application/pdf', 'u-a');
    expect(r.thumb_url).toBeUndefined();
    expect(store.has(r.file_url)).toBe(true);
  });

  it('a refused file (scan) is never rendered', async () => {
    const svc = make();
    svc.scanner = {
      scan: () => Promise.resolve({ verdict: 'infected', signature: 'EICAR' }),
    };
    expect(
      await status(svc.upload(PDF, 'a.pdf', 'application/pdf', 'u-a')),
    ).toBe(422);
    expect(render).not.toHaveBeenCalled();
  });
});

describe('C4 open: the preview opens exactly when its file does', () => {
  it('the uploader opens it (decrypted, image/webp, inline)', async () => {
    const svc = make();
    const r = await svc.upload(PDF, 'a.pdf', 'application/pdf', 'u-a');
    const f = await svc.open(ticket('u-a'), r.thumb_url!, undefined);
    expect(f.headers['Content-Type']).toBe('image/webp');
    expect(f.headers['Content-Disposition']).toBe('inline');
    expect(
      await body(svc.open(ticket('u-a'), r.thumb_url!, undefined)),
    ).toEqual(WEBP);
  });

  it('another user only when the FILE is in a message of theirs (the lookup uses the file path)', async () => {
    const svc = make();
    const r = await svc.upload(PDF, 'a.pdf', 'application/pdf', 'u-a');
    expect(await status(svc.open(ticket('u-b'), r.thumb_url!, undefined))).toBe(
      404,
    );
    expect(findFirst.mock.calls.at(-1)![0].where.file_url).toBe(r.file_url);
    findFirst.mockResolvedValue({ id: 1 });
    expect(
      await body(svc.open(ticket('u-b'), r.thumb_url!, undefined)),
    ).toEqual(WEBP);
  });

  it('a group photo: an active member opens it; asked with the file path (never the preview path), else 404', async () => {
    const svc = make();
    const r = await svc.upload(PNG, 'g.png', 'image/png', 'u-a');
    expect(await status(svc.open(ticket('u-b'), r.file_url, undefined))).toBe(
      404,
    );
    expect(memberFindFirst.mock.calls.at(-1)![0].where).toEqual({
      user_id: 'u-b',
      left_at: null,
      conversation: { avatar_url: r.file_url },
    });
    memberFindFirst.mockResolvedValue({ id: 7 });
    expect(await body(svc.open(ticket('u-b'), r.file_url, undefined))).toEqual(
      PNG,
    );
    // a preview path is checked as its base file
    memberFindFirst.mockClear();
    await status(
      svc.open(ticket('u-c'), `${r.file_url}.thumb.webp`, undefined),
    ).catch(() => undefined);
    expect(memberFindFirst.mock.calls[0]?.[0].where).toMatchObject({
      conversation: { avatar_url: r.file_url },
    });
  });
});

describe('C4 thumbFor (read on send)', () => {
  it('gives the stored preview and its size; nothing for a non-PDF, a missing one or bad metadata', async () => {
    const svc = make();
    const r = await svc.upload(PDF, 'a.pdf', 'application/pdf', 'u-a');
    expect(await svc.thumbFor(r.file_url)).toEqual({
      thumb_url: r.thumb_url,
      width: 453,
      height: 640,
    });
    expect(await svc.thumbFor(r.file_url.replace(/\.pdf$/, '.png'))).toBeNull();
    render.mockResolvedValueOnce(null);
    const r2 = await svc.upload(PDF, 'b.pdf', 'application/pdf', 'u-a');
    expect(await svc.thumbFor(r2.file_url)).toBeNull();
    store.get(r.thumb_url!)!.meta['chat-w'] = '99999';
    expect(await svc.thumbFor(r.file_url)).toBeNull();
  });
});

describe('C4 send: the message row gets the preview from storage, never from the client', () => {
  const sendWith = async (
    attachments: AttachmentsService | undefined,
    a: object,
  ) => {
    const create = jest
      .fn<Promise<unknown>, [{ data: { attachments: { create: object[] } } }]>()
      .mockResolvedValue({
        id: 1,
        hash: 'm',
        conversation_id: 7,
        sender_id: 'u-a',
        type: 'text',
        content: null,
        attachments: [],
        reactions: [],
        reads: [],
        deliveries: [],
        replied_message: null,
        created_at: new Date(),
        updated_at: new Date(),
      });
    const svc = new MessagesService(
      {
        messages: { create },
        message_attachments: { findFirst: jest.fn().mockResolvedValue(null) },
      } as never,
      settings,
      {
        assertNotPendingRequester: jest.fn(),
        assertMembership: jest.fn().mockResolvedValue({
          id: 7,
          hash: 'c',
          type: 'group',
          members: [{ user_id: 'u-a', left_at: null, role: 'member' }],
        }),
      } as never,
      {
        emitToUsers: jest.fn(),
        emitToUser: jest.fn(),
        emit: jest.fn(),
      } as never,
      { assertNotBlocked: jest.fn() } as never,
      undefined,
      attachments,
    );
    (
      svc as unknown as { broadcastToConversation: () => void }
    ).broadcastToConversation = jest.fn();
    await svc.sendMessage('u-a', 'c', { attachments: [a] } as never);
    return create.mock.calls[0][0].data.attachments.create[0];
  };

  it('a PDF with a stored preview: thumb_url, width, height from storage (client values ignored)', async () => {
    const att = make();
    const r = await att.upload(PDF, 'a.pdf', 'application/pdf', 'u-a');
    const row = await sendWith(att, {
      file_url: r.file_url,
      width: 1,
      height: 2,
      thumb_url: '/files/evil.webp',
    });
    expect(row).toMatchObject({
      file_url: r.file_url,
      file_type: 'file',
      thumb_url: r.thumb_url,
      width: 453,
      height: 640,
    });
  });

  it('no preview, or no storage reader: as before (no thumb_url, no size on a file)', async () => {
    const att = make();
    render.mockResolvedValueOnce(null);
    const r = await att.upload(PDF, 'a.pdf', 'application/pdf', 'u-a');
    let row = await sendWith(att, {
      file_url: r.file_url,
      width: 5,
      height: 5,
    });
    expect(row).toMatchObject({ width: null, height: null });
    expect(row).not.toHaveProperty('thumb_url');
    const r2 = await make().upload(PDF, 'b.pdf', 'application/pdf', 'u-a');
    row = await sendWith(undefined, { file_url: r2.file_url });
    expect(row).not.toHaveProperty('thumb_url');
  });

  it('a hand-made path is still refused before any storage read', async () => {
    const att = make();
    const spy = jest.spyOn(att, 'thumbFor');
    const forged = signUploadPath(
      uploadProofKey('other'),
      'u-a',
      'file',
      'pdf',
    );
    await expect(sendWith(att, { file_url: forged })).rejects.toBeInstanceOf(
      HttpException,
    );
    expect(spy).not.toHaveBeenCalled();
  });
});
