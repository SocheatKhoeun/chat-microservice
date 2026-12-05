/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return */
import { HttpException, UnauthorizedException } from '@nestjs/common';
import { GUARDS_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { hash } from 'bcrypt';
import { OauthGuard } from '../../common/guards/oauth/oauth.guard';
import { chatRateLimiter } from '../../common/services/rate-limit/rate-limit';
import { AttachmentsService } from '../attachments/attachments.service';
import {
  ADMIN_VIEWER_PREFIX,
  adminViewer,
  stickerAdminActor,
} from './sticker-admin-actor';
import { StickerAdminServerController } from './sticker-admin-server.controller';
import { StickersService } from './stickers.service';

// the guard's own import path ('src/...') is a build alias jest does not map
jest.mock(
  'src/core/services/prisma/prisma.service',
  () => ({ PrismaService: class {} }),
  { virtual: true },
);

// t3-platform-admin-officer (CEO Yes (b) 2026-12-05): web admins manage packs through the api's trusted-client calls.

const ORG_A = {
  id: 2,
  hash: 'packA',
  scope: 'org',
  org_id: 'orgA',
  archived_at: null,
  cover_sticker_id: null,
  name_km: 'ក',
  name_en: 'A',
  sort: 0,
};
const ORG_B = { ...ORG_A, id: 3, hash: 'packB', org_id: 'orgB' };
const OMS = { ...ORG_A, id: 1, hash: 'packOms', scope: 'oms', org_id: null };
const PACKS = [OMS, ORG_A, ORG_B];

const make = () => {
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
    },
    stickers: { findMany: jest.fn().mockResolvedValue([]) },
  };
  const roles = { get: jest.fn() };
  const settings = {
    getFileBaseUrl: jest.fn((v: string) =>
      Promise.resolve(`https://chat.test/f/${v}`),
    ),
  };
  const svc = new StickersService(
    prisma as any,
    settings as any,
    roles as any,
    {} as any,
    {} as any,
  );
  return {
    svc,
    prisma,
    roles,
    settings,
    ctl: new StickerAdminServerController(svc),
  };
};

const fail = async (p: Promise<unknown> | (() => unknown)) => {
  let e: unknown;
  try {
    await (typeof p === 'function' ? p() : p);
  } catch (x) {
    e = x;
  }
  expect(e).toBeInstanceOf(HttpException);
  const h = e as HttpException;
  return [h.getStatus(), (h.getResponse() as { code?: string }).code];
};

const PLATFORM = { 'x-oms-actor': 'user1', 'x-oms-sticker-role': 'platform' };
const ORG = {
  'x-oms-actor': 'owner2',
  'x-oms-sticker-role': 'org',
  'x-oms-org-id': 'orgA',
};

beforeEach(() => {
  process.env.CHAT_STICKERS = 'on';
  chatRateLimiter.reset();
});
afterAll(() => delete process.env.CHAT_STICKERS);

describe('t3 sticker admin, trusted-client routes', () => {
  it('sits behind the trusted-client guard (Basic id + secret), never the user token', () => {
    expect(
      Reflect.getMetadata(GUARDS_METADATA, StickerAdminServerController),
    ).toEqual([OauthGuard]);
    expect(
      Reflect.getMetadata(PATH_METADATA, StickerAdminServerController),
    ).toBe('v1/server/sticker-admin');
  });

  it('the guard refuses no header and a wrong secret with the same 401', async () => {
    const row = {
      client_id: 'oms-api',
      client_secret: await hash('right-secret', 4),
      is_disabled: false,
    };
    const guard = new OauthGuard({
      oauth_clients: { findUnique: jest.fn().mockResolvedValue(row) },
    } as any);
    const ctx = (authorization?: string) =>
      ({
        switchToHttp: () => ({
          getRequest: () => ({ headers: { authorization }, socket: {} }),
        }),
      }) as any;
    await expect(guard.canActivate(ctx())).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    const wrong =
      'Basic ' + Buffer.from('oms-api:wrong-secret').toString('base64');
    await expect(guard.canActivate(ctx(wrong))).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('the actor headers: platform, or org with its id; anything else is a 400 (never a guess)', async () => {
    expect(stickerAdminActor(PLATFORM)).toEqual({
      id: 'web:user1',
      role: { org_id: null, platform_admin: true, org_admin: false },
      viewer: `${ADMIN_VIEWER_PREFIX}oms`,
    });
    expect(stickerAdminActor(ORG)).toEqual({
      id: 'web:owner2',
      role: { org_id: 'orgA', platform_admin: false, org_admin: true },
      viewer: `${ADMIN_VIEWER_PREFIX}org:orgA`,
    });
    for (const h of [
      {},
      { 'x-oms-sticker-role': 'platform' },
      { ...PLATFORM, 'x-oms-actor': 'a b' },
      { ...PLATFORM, 'x-oms-actor': 'x'.repeat(65) },
      { ...PLATFORM, 'x-oms-org-id': 'orgA' },
      { ...ORG, 'x-oms-org-id': '' },
      { ...ORG, 'x-oms-org-id': '../x' },
      { ...ORG, 'x-oms-sticker-role': 'admin' },
    ])
      expect(await fail(() => stickerAdminActor(h))).toEqual([
        400,
        'STICKER_ACTOR',
      ]);
  });

  it('uses the role the api gave (never asks the sticker-role route); audit/created_by name the web user', async () => {
    const { ctl, roles, prisma } = make();
    const log = jest
      .spyOn((ctl as any).stickers.audit, 'log')
      .mockImplementation(() => undefined);
    await ctl.createPack(PLATFORM, {
      scope: 'oms',
      name_km: 'ក',
      name_en: 'A',
    } as any);
    expect(roles.get).not.toHaveBeenCalled();
    expect(prisma.sticker_packs.create.mock.calls[0][0].data).toMatchObject({
      scope: 'oms',
      org_id: null,
      created_by: 'web:user1',
    });
    await ctl.createPack(ORG, {
      scope: 'org',
      name_km: 'ក',
      name_en: 'A',
    } as any);
    expect(prisma.sticker_packs.create.mock.calls[1][0].data).toMatchObject({
      scope: 'org',
      org_id: 'orgA',
      created_by: 'web:owner2',
    });
    expect(log.mock.calls.map((c) => JSON.parse(String(c[0])).actor)).toEqual([
      'web:user1',
      'web:owner2',
    ]);
  });

  it("an org admin: no OMS pack, and another org's pack is the same 404 as a missing one", async () => {
    const { ctl } = make();
    expect(
      await fail(
        ctl.createPack(ORG, {
          scope: 'oms',
          name_km: 'ក',
          name_en: 'A',
        } as any),
      ),
    ).toEqual([403, 'STICKER_ADMIN_ONLY']);
    for (const p of ['packB', 'packOms', 'nothere'])
      expect(
        await fail(ctl.updatePack(ORG, p, { name_en: 'X' } as any)),
      ).toEqual([404, 'STICKER_PACK_NOT_FOUND']);
    expect(
      await fail(ctl.block(ORG, 'packA', 'st1', { blocked: true } as any)),
    ).toEqual([404, 'STICKER_NOT_FOUND']);
    // a platform admin does not manage org packs either
    expect(
      await fail(ctl.updatePack(PLATFORM, 'packA', { name_en: 'X' } as any)),
    ).toEqual([404, 'STICKER_PACK_NOT_FOUND']);
  });

  it("the list answers with image tickets for the admin viewer, and only that role's packs", async () => {
    const { ctl, prisma, settings } = make();
    const v = await ctl.list(ORG);
    expect(v.role).toEqual({ platform_admin: false, org_admin: true });
    expect(prisma.sticker_packs.findMany.mock.calls[0][0].where).toEqual({
      OR: [{ scope: 'org', org_id: 'orgA' }],
    });
    expect(settings.getFileBaseUrl).toHaveBeenCalledWith(
      `${ADMIN_VIEWER_PREFIX}org:orgA`,
    );
  });
});

describe('t3 sticker admin viewer tickets', () => {
  it('parses only its own form', () => {
    expect(adminViewer('~sticker-admin:oms')).toEqual({ scope: 'oms' });
    expect(adminViewer('~sticker-admin:org:orgA')).toEqual({
      scope: 'org',
      org: 'orgA',
    });
    for (const v of [
      'oms',
      'user1',
      '~sticker-admin:',
      '~sticker-admin:org:',
      '~sticker-admin:org:a/b',
      '~sticker-admin:x',
    ])
      expect(adminViewer(v)).toBeNull();
  });

  it("opens its own org's images and OMS images only; never another org's, never a chat file", async () => {
    const rows: Record<string, unknown> = {
      '/stickers/a.png': {
        id: 2,
        blocked_at: null,
        pack: { scope: 'org', org_id: 'orgA' },
      },
      '/stickers/b.png': {
        id: 3,
        blocked_at: null,
        pack: { scope: 'org', org_id: 'orgB' },
      },
      '/stickers/o.png': {
        id: 1,
        blocked_at: null,
        pack: { scope: 'oms', org_id: null },
      },
      '/stickers/x.png': {
        id: 4,
        blocked_at: new Date(),
        pack: { scope: 'org', org_id: 'orgA' },
      },
    };
    const roles = { get: jest.fn() };
    const svc = new AttachmentsService(
      { getSecret: jest.fn().mockResolvedValue('s') } as any,
      {
        stickers: {
          findFirst: jest.fn(({ where }) =>
            Promise.resolve(rows[where.file_path] ?? null),
          ),
        },
        messages: { findFirst: jest.fn().mockResolvedValue(null) },
        message_attachments: { findFirst: jest.fn().mockResolvedValue(null) },
        conversation_members: { findFirst: jest.fn().mockResolvedValue(null) },
      } as any,
      roles as any,
    );
    const orgA = '~sticker-admin:org:orgA';
    expect(await svc.mayOpen(orgA, '/stickers/a.png')).toBe(true);
    expect(await svc.mayOpen(orgA, '/stickers/o.png')).toBe(true);
    expect(await svc.mayOpen(orgA, '/stickers/b.png')).toBe(false);
    expect(await svc.mayOpen(orgA, '/stickers/x.png')).toBe(false);
    expect(await svc.mayOpen('~sticker-admin:oms', '/stickers/a.png')).toBe(
      false,
    );
    expect(await svc.mayOpen(orgA, '/chat/2026/file.pdf')).toBe(false);
    expect(roles.get).not.toHaveBeenCalled();
  });
});
