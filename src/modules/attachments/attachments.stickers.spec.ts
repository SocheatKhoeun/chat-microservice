/* eslint-disable @typescript-eslint/no-unsafe-member-access */
import { HttpException } from '@nestjs/common';
import type { PrismaService } from '../../core/services/prisma/prisma.service';
import type { SettingService } from '../../core/services/setting/setting.service';
import type { StickerRoleService } from '../../common/services/sticker-role/sticker-role.service';
import {
  SERVED_PATH_RE,
  fileTicketKey,
  signFileTicket,
} from '../../common/utils/file-ticket.util';
import { AttachmentsService } from './attachments.service';

// T3: a sticker image opens by its pack's rules on every open; any refusal is the same 404 as a missing file.
const SECRET = 'test-secret';
const PATH_OMS = '/stickers/omsAAAA.png';
const PATH_A = '/stickers/orgAAAA.webp';
const PATH_GONE = '/stickers/blockedA.png';
const ROWS: Record<string, unknown> = {
  [PATH_OMS]: { id: 1, blocked_at: null, pack: { scope: 'oms', org_id: null } },
  [PATH_A]: { id: 2, blocked_at: null, pack: { scope: 'org', org_id: 'orgA' } },
  [PATH_GONE]: {
    id: 3,
    blocked_at: new Date(),
    pack: { scope: 'oms', org_id: null },
  },
};
const ORGS: Record<string, string | null> = {
  a1: 'orgA',
  b1: 'orgB',
  none: null,
};

const make = (sentTo: string[] = []) => {
  const stickers = {
    findFirst: jest.fn(({ where }) =>
      Promise.resolve(ROWS[where.file_path] ?? null),
    ),
  };
  const messages = {
    findFirst: jest.fn(({ where }) =>
      Promise.resolve(
        sentTo.includes(where.conversation.members.some.user_id) &&
          where.sticker_id === 2
          ? { id: 9 }
          : null,
      ),
    ),
  };
  const attachmentsRow = { findFirst: jest.fn().mockResolvedValue({ id: 1 }) };
  const roles = {
    get: jest.fn((u: string) =>
      Promise.resolve(
        u in ORGS
          ? { org_id: ORGS[u], platform_admin: false, org_admin: false }
          : null,
      ),
    ),
  };
  const svc = new AttachmentsService(
    {
      getSecret: jest.fn().mockResolvedValue(SECRET),
      getS3Settings: jest.fn(),
    } as unknown as SettingService,
    {
      stickers,
      messages,
      message_attachments: attachmentsRow,
      conversation_members: { findFirst: jest.fn() },
    } as unknown as PrismaService,
    roles as unknown as StickerRoleService,
    // chat-file-links: the session part has its own spec
    { live: () => Promise.resolve(true) } as never,
  );
  return { svc, stickers, messages, attachmentsRow };
};

describe('T3 sticker files (the ticket route)', () => {
  it('an OMS sticker opens for anyone with a ticket; a taken-down or unknown one never', async () => {
    const { svc } = make();
    expect(await svc.mayOpen('b1', PATH_OMS)).toBe(true);
    expect(await svc.mayOpen('unknown-user', PATH_OMS)).toBe(true);
    expect(await svc.mayOpen('a1', PATH_GONE)).toBe(false);
    expect(await svc.mayOpen('a1', '/stickers/nothere.png')).toBe(false);
  });

  it('an org sticker: its own org, or a member of a chat it was sent in; never an attachment row or upload proof', async () => {
    const { svc, attachmentsRow } = make(['b2']);
    expect(await svc.mayOpen('a1', PATH_A)).toBe(true);
    expect(await svc.mayOpen('b1', PATH_A)).toBe(false);
    expect(await svc.mayOpen('none', PATH_A)).toBe(false);
    expect(await svc.mayOpen('b2', PATH_A)).toBe(true); // the api is down for b2, but it was sent in b2's chat
    expect(attachmentsRow.findFirst).not.toHaveBeenCalled();
  });

  it('another org opening the file path gets the same 404 as a missing file (never 403), before storage is touched', async () => {
    const { svc } = make();
    const initS3 = jest.spyOn(
      svc as unknown as { initS3: () => Promise<void> },
      'initS3',
    );
    const ticket = signFileTicket(fileTicketKey(SECRET), 'b1');
    for (const p of [PATH_A, '/stickers/nothere.png', PATH_GONE]) {
      const e = (await svc
        .open(ticket, p, undefined)
        .catch((x: unknown) => x)) as HttpException;
      expect(e).toBeInstanceOf(HttpException);
      expect(e.getStatus()).toBe(404);
      expect((e.getResponse() as { code: string }).code).toBe('FILE_NOT_FOUND');
    }
    expect(initS3).not.toHaveBeenCalled();
  });

  it('S4: a stored sticker name is always one the file route serves (the krama 404: a base64url name began with "-")', async () => {
    const { svc } = make();
    const anySvc = svc as unknown as Record<string, unknown>;
    const stored: string[] = [];
    anySvc.scan = jest.fn().mockResolvedValue(undefined);
    anySvc.initS3 = jest.fn().mockResolvedValue(undefined);
    anySvc.s3Client = { bucketExists: jest.fn().mockResolvedValue(true) };
    anySvc.store = jest.fn((path: string) => {
      stored.push(path);
      return Promise.resolve();
    });
    for (let i = 0; i < 300; i++)
      await svc.storeSticker(Buffer.from('x'), 'image/webp', 'webp', 'u1');
    expect(stored).toHaveLength(300);
    for (const p of stored) {
      expect(p).toMatch(/^\/stickers\/[0-9a-f]{36}\.webp$/);
      expect(SERVED_PATH_RE.test(p)).toBe(true);
    }
  });
});
