/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-explicit-any */
import { HttpException } from '@nestjs/common';
import { chatRateLimiter } from '../../common/services/rate-limit/rate-limit';
import type { StickerRole } from '../../common/services/sticker-role/sticker-role.service';
import { StickersService } from './stickers.service';
import {
  EMOJI_RE,
  cleanEmoji,
  cleanText,
  stickersEnabled,
} from './stickers.model';

// a real 256x256 PNG header set (IHDR + IDAT + IEND): readStickerImage reads headers only
const chunk = (type: string, data: Buffer) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  return Buffer.concat([
    len,
    Buffer.from(type, 'latin1'),
    data,
    Buffer.alloc(4),
  ]);
};
const pngFile = (seed = 7) => {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(256, 0);
  ihdr.writeUInt32BE(256, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', Buffer.alloc(32, seed)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
};

type Pack = {
  id: number;
  hash: string;
  scope: string;
  org_id: string | null;
  archived_at: Date | null;
  cover_sticker_id: number | null;
  name_km: string;
  name_en: string;
  sort: number;
};
const OMS: Pack = {
  id: 1,
  hash: 'packOms',
  scope: 'oms',
  org_id: null,
  archived_at: null,
  cover_sticker_id: null,
  name_km: 'ក',
  name_en: 'A',
  sort: 0,
};
const ORG_A = { ...OMS, id: 2, hash: 'packA', scope: 'org', org_id: 'orgA' };
const ORG_B = { ...OMS, id: 3, hash: 'packB', scope: 'org', org_id: 'orgB' };
const PACKS = [OMS, ORG_A, ORG_B];
const sticker = (id: number, pack: Pack, extra: object = {}) => ({
  id,
  hash: `st${id}`,
  pack_id: pack.id,
  pack,
  file_path: `/stickers/f${id}.png`,
  mime: 'image/png',
  width: 256,
  height: 256,
  size_bytes: 100,
  sha256: 'x'.repeat(64),
  emoji: '🙏',
  keywords_km: null,
  keywords_en: null,
  sort: 0,
  archived_at: null,
  blocked_at: null,
  ...extra,
});

const ROLES: Record<string, StickerRole | null> = {
  super: { org_id: null, platform_admin: true, org_admin: false },
  adminA: { org_id: 'orgA', platform_admin: false, org_admin: true },
  memberA: { org_id: 'orgA', platform_admin: false, org_admin: false },
  memberB: { org_id: 'orgB', platform_admin: false, org_admin: false },
  down: null,
};

const make = (stickers: ReturnType<typeof sticker>[] = []) => {
  const prisma = {
    sticker_packs: {
      findUnique: jest.fn(({ where }) =>
        Promise.resolve(PACKS.find((p) => p.hash === where.hash) ?? null),
      ),
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn(({ data }) =>
        Promise.resolve({
          id: 9,
          archived_at: null,
          cover_sticker_id: null,
          ...data,
        }),
      ),
      update: jest.fn(({ data }) => Promise.resolve({ ...ORG_A, ...data })),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    stickers: {
      findUnique: jest.fn(({ where }) =>
        Promise.resolve(stickers.find((s) => s.hash === where.hash) ?? null),
      ),
      findFirst: jest.fn(({ where }) =>
        Promise.resolve(
          stickers.find(
            (s) =>
              (!where.hash || s.hash === where.hash) &&
              (!where.pack_id || s.pack_id === where.pack_id) &&
              (!where.sha256 || s.sha256 === where.sha256),
          ) ?? null,
        ),
      ),
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn(({ data }) =>
        Promise.resolve({
          id: 50,
          archived_at: null,
          blocked_at: null,
          ...data,
        }),
      ),
      update: jest.fn(({ data }) =>
        Promise.resolve({ ...stickers[0], ...data }),
      ),
    },
  };
  const messages = { sendMessage: jest.fn().mockResolvedValue({ hash: 'm1' }) };
  const files = {
    storeSticker: jest.fn().mockResolvedValue('/stickers/new.png'),
  };
  const roles = {
    get: jest.fn((u: string) => Promise.resolve(ROLES[u] ?? null)),
  };
  const settings = {
    getFileBaseUrl: jest
      .fn()
      .mockResolvedValue('https://chat.test/api/v1/attachments/f/T'),
  };
  const svc = new StickersService(
    prisma as any,
    settings as any,
    roles as any,
    files as any,
    messages as any,
  );
  return { svc, prisma, messages, files, roles };
};

const fail = async (p: Promise<unknown>) => {
  const e = (await p.then(
    () => null,
    (x: unknown) => x,
  )) as HttpException;
  expect(e).toBeInstanceOf(HttpException);
  return [e.getStatus(), (e.getResponse() as { code?: string }).code];
};

beforeEach(() => {
  process.env.CHAT_STICKERS = 'on';
  process.env.CHAT_PUBLIC_URL = 'https://chat.test';
  chatRateLimiter.reset();
});
afterAll(() => {
  delete process.env.CHAT_STICKERS;
  delete process.env.CHAT_PUBLIC_URL;
});

describe('T3 stickers: flag, text rules', () => {
  it('off unless CHAT_STICKERS=on: every call is a 404', async () => {
    expect(stickersEnabled({})).toBe(false);
    expect(stickersEnabled({ CHAT_STICKERS: 'ON ' })).toBe(true);
    process.env.CHAT_STICKERS = 'off';
    const { svc, messages } = make([sticker(1, OMS)]);
    expect((await fail(svc.list('memberA')))[0]).toBe(404);
    expect(
      (await fail(svc.send('memberA', 'c1', { sticker_hash: 'st1' })))[0],
    ).toBe(404);
    expect((await fail(svc.adminList('super')))[0]).toBe(404);
    expect(
      (
        await fail(
          svc.createPack('super', { scope: 'oms', name_km: 'ក', name_en: 'A' }),
        )
      )[0],
    ).toBe(404);
    expect(messages.sendMessage).not.toHaveBeenCalled();
  });

  it('names and emoji: Khmer kept, control/bidi refused, one emoji only', () => {
    expect(cleanText('  ស្ទីគ័រ   ខ្មែរ ', 80)).toBe('ស្ទីគ័រ ខ្មែរ');
    expect(cleanText('a‮b', 80)).toBeNull();
    expect(cleanText('a\u0007', 80)).toBeNull();
    expect(cleanText('x'.repeat(81), 80)).toBeNull();
    expect(cleanEmoji('🙏')).toBe('🙏');
    expect(cleanEmoji('👨‍👩‍👧')).not.toBeNull();
    expect(cleanEmoji('🇰🇭')).toBe('🇰🇭');
    expect(cleanEmoji('hi')).toBeNull();
    expect(cleanEmoji('🙏<b>')).toBeNull();
    expect(EMOJI_RE.test('1')).toBe(false);
  });
});

describe('T3 stickers: who may use which pack', () => {
  it('list: OMS packs for everyone, org packs only for that org (the org comes from the api)', async () => {
    const { svc, prisma } = make();
    await svc.list('memberA');
    expect(prisma.sticker_packs.findMany.mock.calls[0][0].where.OR).toEqual([
      { scope: 'oms' },
      { scope: 'org', org_id: 'orgA' },
    ]);
    await svc.list('down');
    expect(prisma.sticker_packs.findMany.mock.calls[1][0].where.OR).toEqual([
      { scope: 'oms' },
    ]);
  });

  it('send: content is the emoji, the sticker id rides in the options, no link preview', async () => {
    const { svc, messages } = make([sticker(1, ORG_A, { emoji: '🪷' })]);
    await svc.send('memberA', 'c1', {
      sticker_hash: 'st1',
      replied_message_hash: 'r1',
      silent: true,
    });
    expect(messages.sendMessage).toHaveBeenCalledWith(
      'memberA',
      'c1',
      {
        content: '🪷',
        replied_message_hash: 'r1',
        topic_hash: undefined,
        silent: true,
        link_preview: false,
      },
      { stickerId: 1 },
    );
  });

  it("send: another org's, archived, taken-down or missing sticker = the same 400", async () => {
    const list = [
      sticker(1, ORG_A),
      sticker(2, OMS, { archived_at: new Date() }),
      sticker(3, OMS, { blocked_at: new Date() }),
      sticker(4, { ...OMS, archived_at: new Date() }),
      sticker(5, OMS),
    ];
    const { svc, messages } = make(list);
    for (const [u, h] of [
      ['memberB', 'st1'],
      ['down', 'st1'],
      ['memberA', 'st2'],
      ['memberA', 'st3'],
      ['memberA', 'st4'],
      ['memberA', 'nope'],
    ])
      expect(await fail(svc.send(u, 'c1', { sticker_hash: h }))).toEqual([
        400,
        'STICKER_UNAVAILABLE',
      ]);
    expect(messages.sendMessage).not.toHaveBeenCalled();
    await svc.send('down', 'c1', { sticker_hash: 'st5' }); // an OMS sticker needs no answer from the api
    expect(messages.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('send: at most 20 stickers a minute', async () => {
    const { svc } = make([sticker(1, OMS)]);
    for (let i = 0; i < 20; i++)
      await svc.send('memberA', 'c1', { sticker_hash: 'st1' });
    expect(
      (await fail(svc.send('memberA', 'c1', { sticker_hash: 'st1' })))[0],
    ).toBe(429);
  });
});

describe('T3 stickers: who manages which pack', () => {
  it('create: oms = platform super admin only; org = that org admin, org from the api (never the client)', async () => {
    const { svc, prisma } = make();
    expect(
      await fail(
        svc.createPack('adminA', { scope: 'oms', name_km: 'ក', name_en: 'A' }),
      ),
    ).toEqual([403, 'STICKER_ADMIN_ONLY']);
    expect(
      await fail(
        svc.createPack('memberA', { scope: 'org', name_km: 'ក', name_en: 'A' }),
      ),
    ).toEqual([403, 'STICKER_ADMIN_ONLY']);
    expect(
      await fail(
        svc.createPack('down', { scope: 'org', name_km: 'ក', name_en: 'A' }),
      ),
    ).toEqual([503, 'STICKER_ROLE_UNAVAILABLE']);
    await svc.createPack('adminA', {
      scope: 'org',
      name_km: 'ក្រមា',
      name_en: 'Krama',
      org_id: 'orgB',
    } as any);
    expect(prisma.sticker_packs.create.mock.calls[0][0].data).toMatchObject({
      scope: 'org',
      org_id: 'orgA',
      created_by: 'adminA',
    });
    await svc.createPack('super', { scope: 'oms', name_km: 'ក', name_en: 'A' });
    expect(prisma.sticker_packs.create.mock.calls[1][0].data).toMatchObject({
      scope: 'oms',
      org_id: null,
    });
    prisma.sticker_packs.count.mockResolvedValueOnce(50);
    expect(
      await fail(
        svc.createPack('super', { scope: 'oms', name_km: 'ក', name_en: 'A' }),
      ),
    ).toEqual([409, 'STICKER_PACK_LIMIT']);
  });

  it("another org's pack (and an OMS pack for an org admin) is a 404, like a pack that does not exist", async () => {
    const { svc, prisma, files } = make([sticker(1, ORG_B)]);
    for (const [u, p] of [
      ['adminA', 'packB'],
      ['adminA', 'packOms'],
      ['adminA', 'nope'],
      ['memberA', 'packA'],
      ['super', 'packA'],
    ]) {
      expect(await fail(svc.updatePack(u, p, { name_en: 'X' }))).toEqual([
        404,
        'STICKER_PACK_NOT_FOUND',
      ]);
      expect(
        await fail(
          svc.addSticker(u, p, { buffer: pngFile() }, { emoji: '🙏' }),
        ),
      ).toEqual([404, 'STICKER_PACK_NOT_FOUND']);
      expect(await fail(svc.updateSticker(u, p, 'st1', { sort: 1 }))).toEqual([
        404,
        'STICKER_PACK_NOT_FOUND',
      ]);
    }
    expect(prisma.sticker_packs.update).not.toHaveBeenCalled();
    expect(files.storeSticker).not.toHaveBeenCalled();
  });

  it('add: checks emoji and image, stores the stripped bytes, sets the cover; a duplicate is 409', async () => {
    const { svc, prisma, files } = make();
    expect(
      await fail(
        svc.addSticker(
          'adminA',
          'packA',
          { buffer: pngFile() },
          { emoji: 'x' },
        ),
      ),
    ).toEqual([400, 'STICKER_EMOJI']);
    expect(
      await fail(
        svc.addSticker(
          'adminA',
          'packA',
          { buffer: Buffer.from('GIF89a') },
          { emoji: '🙏' },
        ),
      ),
    ).toEqual([415, 'STICKER_TYPE']);
    expect(
      await fail(svc.addSticker('adminA', 'packA', undefined, { emoji: '🙏' })),
    ).toEqual([400, 'STICKER_TYPE']);
    const out = await svc.addSticker(
      'adminA',
      'packA',
      { buffer: pngFile() },
      { emoji: '🙏', keywords_en: 'thanks', sort: '3' },
    );
    expect(files.storeSticker).toHaveBeenCalledWith(
      expect.any(Buffer),
      'image/png',
      'png',
      'adminA',
    );
    expect(prisma.stickers.create.mock.calls[0][0].data).toMatchObject({
      pack_id: 2,
      emoji: '🙏',
      keywords_en: 'thanks',
      sort: 3,
      width: 256,
    });
    expect(prisma.sticker_packs.updateMany).toHaveBeenCalledWith({
      where: { id: 2, cover_sticker_id: null },
      data: { cover_sticker_id: 50 },
    });
    expect(out.url).toBe(
      'https://chat.test/api/v1/attachments/f/T/stickers/new.png',
    );
    prisma.stickers.findFirst.mockResolvedValueOnce({ id: 1 } as any);
    expect(
      await fail(
        svc.addSticker(
          'adminA',
          'packA',
          { buffer: pngFile() },
          { emoji: '🙏' },
        ),
      ),
    ).toEqual([409, 'STICKER_DUPLICATE']);
    prisma.stickers.count.mockResolvedValueOnce(120);
    expect(
      await fail(
        svc.addSticker(
          'adminA',
          'packA',
          { buffer: pngFile(9) },
          { emoji: '🙏' },
        ),
      ),
    ).toEqual([409, 'STICKER_LIMIT']);
  });

  it('add: refused while chat does not serve its own files', async () => {
    delete process.env.CHAT_PUBLIC_URL;
    const { svc } = make();
    expect(
      await fail(
        svc.addSticker(
          'adminA',
          'packA',
          { buffer: pngFile() },
          { emoji: '🙏' },
        ),
      ),
    ).toEqual([503, 'STICKERS_NEED_FILE_ROUTE']);
  });

  it('take down: the platform super admin only (an org admin gets a 404, even on their own pack)', async () => {
    const { svc, prisma } = make([sticker(1, ORG_A)]);
    expect(
      await fail(svc.blockSticker('adminA', 'packA', 'st1', { blocked: true })),
    ).toEqual([404, 'STICKER_NOT_FOUND']);
    await svc.blockSticker('super', 'packA', 'st1', { blocked: true });
    expect(
      prisma.stickers.update.mock.calls[0][0].data.blocked_at,
    ).toBeInstanceOf(Date);
  });

  it('admin list: 403 for a plain member; an org admin sees only their org', async () => {
    const { svc, prisma } = make();
    expect(await fail(svc.adminList('memberA'))).toEqual([
      403,
      'STICKER_ADMIN_ONLY',
    ]);
    await svc.adminList('adminA');
    expect(prisma.sticker_packs.findMany.mock.calls[0][0].where.OR).toEqual([
      { scope: 'org', org_id: 'orgA' },
    ]);
  });
});
