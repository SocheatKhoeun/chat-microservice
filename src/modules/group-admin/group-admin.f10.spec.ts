/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument, @typescript-eslint/require-await */
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { GroupAdminService, parseUntil } from './group-admin.service';
import { BanDto, RestrictDto } from './group-admin.model';
import {
  DEFAULT_ADMIN_RIGHTS,
  isBannedNow,
  permBit,
  rightBit,
} from '../../common/utils/group-admin';
import {
  conversations,
  events,
  fail,
  group,
  member,
  on,
} from './group-admin.fakespec';

/** P4e F10: ban and restrict (CHAT_GROUP_ADMIN=on; off = 404 and adding back as before). */
afterEach(() => delete process.env.CHAT_GROUP_ADMIN);

const NOW = new Date('2026-12-08T00:00:00Z');
const inMs = (ms: number) => new Date(NOW.getTime() + ms).toISOString();
const DAY = 86_400_000;

const g = (opts: { adminRights?: number | null; extra?: any[] } = {}) =>
  group('group', {
    members: [
      member(1, 'own', 'owner'),
      member(2, 'adm', 'admin', {
        admin_rights: opts.adminRights ?? null,
        promoted_by: 'own',
      }),
      member(3, 'mem', 'member'),
      member(4, 'mem2', 'member'),
      ...(opts.extra ?? []),
    ],
  });

function admin(conv: any = g()) {
  const c = conversations(conv);
  const ev = events();
  return { svc: new GroupAdminService(c.prisma, c.svc, ev as never), c, ev };
}
const updates = (c: any) =>
  c.calls.filter((x: any) => x.op === 'conversation_members.update');

describe('P4e F10 helpers', () => {
  it('isBannedNow: a ban with no end lasts; one that ran out does not', () => {
    expect(isBannedNow({ banned_at: NOW }, NOW)).toBe(true);
    expect(
      isBannedNow({ banned_at: NOW, banned_until: new Date(inMs(1000)) }, NOW),
    ).toBe(true);
    expect(isBannedNow({ banned_at: NOW, banned_until: NOW }, NOW)).toBe(false);
    expect(isBannedNow({ banned_at: null }, NOW)).toBe(false);
    expect(isBannedNow(undefined, NOW)).toBe(false);
  });

  it('parseUntil: null/absent = for good; 30 s to 366 days ahead; else 400 UNTIL_INVALID', async () => {
    expect(parseUntil(undefined, NOW)).toBeNull();
    expect(parseUntil(null, NOW)).toBeNull();
    expect(parseUntil(inMs(30_000), NOW)!.getTime()).toBe(
      NOW.getTime() + 30_000,
    );
    expect(parseUntil(inMs(366 * DAY), NOW)).not.toBeNull();
    for (const bad of [
      inMs(29_000),
      inMs(-DAY),
      inMs(367 * DAY),
      'not a date',
    ]) {
      let err: any;
      try {
        parseUntil(bad, NOW);
      } catch (e) {
        err = e;
      }
      expect(err?.getStatus()).toBe(400);
      expect(err.getResponse().code).toBe('UNTIL_INVALID');
    }
  });

  it('bodies: until must be ISO; permissions must be booleans and present', async () => {
    const bad = async (cls: any, body: object) =>
      (await validate(plainToInstance(cls, body))).length > 0;
    expect(await bad(BanDto, {})).toBe(false);
    expect(await bad(BanDto, { until: null })).toBe(false);
    expect(await bad(BanDto, { until: '2026-12-09T00:00:00Z' })).toBe(false);
    expect(await bad(BanDto, { until: 'tomorrow' })).toBe(true);
    expect(await bad(BanDto, { until: 5 })).toBe(true);
    expect(await bad(RestrictDto, {})).toBe(true);
    expect(await bad(RestrictDto, { permissions: { send_media: 'no' } })).toBe(
      true,
    );
    expect(await bad(RestrictDto, { permissions: { send_media: false } })).toBe(
      false,
    );
  });
});

describe('P4e F10 ban', () => {
  it('flag off: every route 404, nothing written', async () => {
    const a = admin();
    expect((await fail(a.svc.ban('own', 'g1', 'mem', null))).status).toBe(404);
    expect((await fail(a.svc.unban('own', 'g1', 'mem'))).status).toBe(404);
    expect((await fail(a.svc.listBans('own', 'g1'))).status).toBe(404);
    expect(
      (
        await fail(
          a.svc.restrict('own', 'g1', 'mem', { send_media: false }, null),
        )
      ).status,
    ).toBe(404);
    expect(a.c.calls.filter((x) => x.op.includes('update'))).toEqual([]);
  });

  it('an admin bans a member: out (left_at), banned, log in the same transaction, room left, member:removed banned', async () => {
    on();
    const a = admin();
    const out = await a.svc.ban('adm', 'g1', 'mem', inMs(DAY), NOW);
    expect(out).toMatchObject({ user_id: 'mem', banned_by: 'adm' });
    expect(updates(a.c)[0].args.data).toMatchObject({
      banned_at: NOW,
      banned_by: 'adm',
      banned_until: new Date(inMs(DAY)),
      left_at: NOW,
      role: 'member',
      admin_rights: null,
      promoted_by: null,
      denied_perms: null,
      restricted_until: null,
    });
    expect(a.c.calls.filter((x) => x.via === 'tx').map((x) => x.op)).toEqual([
      'conversation_members.update',
      'conversation_admin_log.createMany',
    ]);
    expect(a.c.logs[0]).toMatchObject({
      action: 'member_banned',
      actor_id: 'adm',
      target_user_id: 'mem',
      details: { until: inMs(DAY), was_member: true },
    });
    expect(a.ev.leaveConversationRoom).toHaveBeenCalledWith('g1', 'mem');
    expect(a.ev.broadcastToConversation).toHaveBeenCalledWith(
      'g1',
      expect.any(Array),
      'member:removed',
      expect.objectContaining({
        user_id: 'mem',
        removed_by: 'adm',
        banned: true,
      }),
    );
  });

  it('a former member can be banned (no removal event); banning again keeps banned_at and changes the end', async () => {
    on();
    const left = member(5, 'gone', 'member', {
      left_at: new Date('2026-01-01'),
    });
    const a = admin(g({ extra: [left] }));
    await a.svc.ban('own', 'g1', 'gone', null, NOW);
    expect(updates(a.c)[0].args.data).not.toHaveProperty('left_at');
    expect(a.ev.broadcastToConversation).not.toHaveBeenCalled();
    const first = new Date('2026-12-01T00:00:00Z');
    const again = admin(
      g({
        extra: [
          member(5, 'gone', 'member', {
            left_at: first,
            banned_at: first,
            banned_by: 'adm',
          }),
        ],
      }),
    );
    await again.svc.ban('own', 'g1', 'gone', inMs(DAY), NOW);
    expect(updates(again.c)[0].args.data).toMatchObject({
      banned_at: first,
      banned_until: new Date(inMs(DAY)),
    });
  });

  it('refusals: member 403, admin without ban_users 403, self 400, never a member 404, owner and an admin above 403 BAN_TARGET_DENIED, bad until 400', async () => {
    on();
    const conv = g({
      extra: [
        member(5, 'mine', 'admin', { promoted_by: 'adm' }),
        member(6, 'theirs', 'admin', { promoted_by: 'own' }),
      ],
    });
    const a = admin(conv);
    expect((await fail(a.svc.ban('mem', 'g1', 'mem2', null))).body.code).toBe(
      'GROUP_RIGHT_DENIED',
    );
    expect(
      (
        await fail(
          admin(
            g({
              adminRights: DEFAULT_ADMIN_RIGHTS & ~rightBit('ban_users'),
            }),
          ).svc.ban('adm', 'g1', 'mem', null),
        )
      ).body,
    ).toMatchObject({ code: 'GROUP_RIGHT_DENIED', right: 'ban_users' });
    expect((await fail(a.svc.ban('adm', 'g1', 'adm', null))).body.code).toBe(
      'BAN_SELF',
    );
    expect((await fail(a.svc.ban('adm', 'g1', 'ghost', null))).status).toBe(
      404,
    );
    expect((await fail(a.svc.ban('adm', 'g1', 'own', null))).body.code).toBe(
      'BAN_TARGET_DENIED',
    );
    expect((await fail(a.svc.ban('adm', 'g1', 'theirs', null))).body.code).toBe(
      'BAN_TARGET_DENIED',
    );
    expect(
      (await fail(a.svc.ban('adm', 'g1', 'mem', inMs(1000), NOW))).body.code,
    ).toBe('UNTIL_INVALID');
    expect(a.c.logs).toEqual([]);
    // an admin may ban an admin they promoted; the owner any admin
    await a.svc.ban('adm', 'g1', 'mine', null, NOW);
    await admin(conv).svc.ban('own', 'g1', 'theirs', null, NOW);
  });

  it('list: banned now only (a ban that ran out is gone); needs ban_users', async () => {
    on();
    const a = admin(
      g({
        extra: [
          member(5, 'b1', 'member', {
            left_at: NOW,
            banned_at: NOW,
            banned_by: 'own',
          }),
          member(6, 'b2', 'member', {
            left_at: NOW,
            banned_at: NOW,
            banned_until: new Date(NOW.getTime() - 1),
          }),
        ],
      }),
    );
    const list = await a.svc.listBans('adm', 'g1', NOW);
    expect(list).toEqual([
      { user_id: 'b1', banned_by: 'own', banned_at: NOW, banned_until: null },
    ]);
    expect((await fail(a.svc.listBans('mem', 'g1'))).status).toBe(403);
  });

  it('unban: clears the ban, logs, tells owner/admins only; not banned → 404 NOT_BANNED; member 403', async () => {
    on();
    const a = admin(
      g({
        extra: [
          member(5, 'b1', 'member', { left_at: NOW, banned_at: NOW }),
          member(6, 'old', 'member', {
            left_at: NOW,
            banned_at: NOW,
            banned_until: new Date(NOW.getTime() - 1),
          }),
        ],
      }),
    );
    expect((await fail(a.svc.unban('mem', 'g1', 'b1'))).status).toBe(403);
    expect((await fail(a.svc.unban('adm', 'g1', 'mem', NOW))).body.code).toBe(
      'NOT_BANNED',
    );
    expect((await fail(a.svc.unban('adm', 'g1', 'old', NOW))).body.code).toBe(
      'NOT_BANNED',
    );
    await a.svc.unban('adm', 'g1', 'b1', NOW);
    expect(updates(a.c)[0].args.data).toEqual({
      banned_at: null,
      banned_by: null,
      banned_until: null,
    });
    expect(a.c.logs[0]).toMatchObject({
      action: 'member_unbanned',
      target_user_id: 'b1',
    });
    expect(a.ev.notifyUsers).toHaveBeenCalledWith(
      ['own', 'adm'],
      'member:unbanned',
      expect.objectContaining({ user_id: 'b1', unbanned_by: 'adm' }),
    );
  });
});

describe('P4e F10 adding back', () => {
  it('a banned user: 403 USER_BANNED, nothing written; one whose ban ran out comes back on their own row', async () => {
    on();
    const conv = g({
      extra: [
        member(5, 'b1', 'member', { left_at: NOW, banned_at: NOW }),
        member(6, 'b2', 'member', {
          left_at: NOW,
          banned_at: NOW,
          banned_until: new Date(Date.now() - 1000),
          admin_rights: 3,
        }),
      ],
    });
    const c = conversations(conv);
    const r = await fail(
      c.svc.addGroupMembers('adm', 'g1', {
        member_user_ids: ['b1', 'n1'],
      }),
    );
    expect(r.body).toMatchObject({ code: 'USER_BANNED', user_ids: ['b1'] });
    expect(
      c.calls.filter((x) => x.op.includes('conversation_members')),
    ).toEqual([]);
    const d = conversations(conv);
    await d.svc.addGroupMembers('adm', 'g1', {
      member_user_ids: ['b2', 'n1'],
    });
    const tx = d.calls.filter((x) => x.via === 'tx');
    expect(tx.map((x) => x.op)).toEqual([
      'conversation_members.updateMany',
      'conversation_members.createMany',
      'conversation_admin_log.createMany',
    ]);
    expect(tx[0].args.where.user_id).toEqual({ in: ['b2'] });
    expect(tx[0].args.data).toMatchObject({
      left_at: null,
      role: 'member',
      admin_rights: null,
      banned_at: null,
    });
    expect(tx[1].args.data.map((x: any) => x.user_id)).toEqual(['n1']);
  });

  it('flag off: a banned row is not checked (as before) and comes back on its own row', async () => {
    const c = conversations(
      g({
        extra: [member(5, 'b1', 'member', { left_at: NOW, banned_at: NOW })],
      }),
    );
    await c.svc.addGroupMembers('own', 'g1', {
      member_user_ids: ['b1'],
    });
    const ops = c.calls.map((x) => x.op);
    expect(ops).toContain('conversation_members.updateMany');
    expect(ops).not.toContain('conversation_members.createMany');
  });

  it('flag off: remove -> add back reuses the old row (no duplicate row, no P2002 500); a new member gets a new row', async () => {
    expect(process.env.CHAT_GROUP_ADMIN).toBeUndefined();
    const c = conversations(
      g({ extra: [member(5, 'r1', 'member', { left_at: NOW })] }),
    );
    await c.svc.addGroupMembers('own', 'g1', {
      member_user_ids: ['r1', 'n1'],
    });
    const up = c.calls.filter(
      (x) => x.op === 'conversation_members.updateMany',
    );
    const mk = c.calls.filter(
      (x) => x.op === 'conversation_members.createMany',
    );
    expect(up).toHaveLength(1);
    expect(up[0].args.where.user_id).toEqual({ in: ['r1'] });
    expect(up[0].args.data).toMatchObject({ left_at: null, role: 'member' });
    expect(mk).toHaveLength(1);
    expect(mk[0].args.data.map((x: any) => x.user_id)).toEqual(['n1']);
    expect(
      c.calls.some((x) => x.op === 'conversation_admin_log.createMany'),
    ).toBe(false);
  });
});

describe('P4e F10 restrict', () => {
  it('takes the false keys away until a time; log old/new; only the member and owner/admins hear of it', async () => {
    on();
    const a = admin();
    const out = await a.svc.restrict(
      'adm',
      'g1',
      'mem',
      { send_media: false, send_polls: false, send_messages: true },
      inMs(DAY),
      NOW,
    );
    expect(out.permissions).toMatchObject({
      send_media: false,
      send_polls: false,
      send_messages: true,
    });
    expect(updates(a.c)[0].args.data).toEqual({
      denied_perms: permBit('send_media') | permBit('send_polls'),
      restricted_until: new Date(inMs(DAY)),
    });
    expect(a.c.logs[0]).toMatchObject({
      action: 'member_restricted',
      target_user_id: 'mem',
      details: { until: inMs(DAY) },
    });
    expect(a.c.logs[0].details.old.send_media).toBe(true);
    expect(a.c.logs[0].details.new.send_media).toBe(false);
    expect(a.ev.notifyUsers).toHaveBeenCalledWith(
      ['mem', 'own', 'adm'],
      'member:restricted',
      expect.objectContaining({ user_id: 'mem', conversation_hash: 'g1' }),
    );
    expect(a.ev.broadcastToConversation).not.toHaveBeenCalled();
  });

  it('no false key lifts it (until ignored, no 400)', async () => {
    on();
    const a = admin(
      g({
        extra: [
          member(5, 'r', 'member', {
            denied_perms: permBit('send_media'),
            restricted_until: null,
          }),
        ],
      }),
    );
    const out = await a.svc.restrict(
      'own',
      'g1',
      'r',
      { send_media: true },
      inMs(1),
      NOW,
    );
    expect(out.until).toBeNull();
    expect(updates(a.c)[0].args.data).toEqual({
      denied_perms: null,
      restricted_until: null,
    });
    expect(a.c.logs[0].details.old.send_media).toBe(false);
  });

  it('refusals: member 403, admin without ban_users 403, an admin or the owner as target 403 RESTRICT_TARGET_DENIED, not a member 404, bad until 400', async () => {
    on();
    const a = admin();
    expect(
      (
        await fail(
          a.svc.restrict('mem', 'g1', 'mem2', { send_media: false }, null),
        )
      ).body.code,
    ).toBe('GROUP_RIGHT_DENIED');
    expect(
      (
        await fail(
          admin(
            g({ adminRights: DEFAULT_ADMIN_RIGHTS & ~rightBit('ban_users') }),
          ).svc.restrict('adm', 'g1', 'mem', { send_media: false }, null),
        )
      ).body,
    ).toMatchObject({ code: 'GROUP_RIGHT_DENIED', right: 'ban_users' });
    for (const t of ['own', 'adm'])
      expect(
        (
          await fail(
            a.svc.restrict('own', 'g1', t, { send_media: false }, null),
          )
        ).body.code,
      ).toBe('RESTRICT_TARGET_DENIED');
    expect(
      (
        await fail(
          a.svc.restrict('adm', 'g1', 'ghost', { send_media: false }, null),
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await fail(
          a.svc.restrict(
            'adm',
            'g1',
            'mem',
            { send_media: false },
            inMs(5),
            NOW,
          ),
        )
      ).body.code,
    ).toBe('UNTIL_INVALID');
    expect(a.c.logs).toEqual([]);
  });

  it('members list: owner/admins see a running restriction, members do not; flag off never', async () => {
    on();
    const conv = g({
      extra: [
        member(5, 'r', 'member', {
          denied_perms: permBit('send_media'),
          restricted_until: new Date(Date.now() + DAY),
        }),
        member(6, 'x', 'member', {
          denied_perms: permBit('send_media'),
          restricted_until: new Date(Date.now() - 1000),
        }),
      ],
    });
    const c = conversations(conv);
    const asAdmin = await c.svc.listGroupMembers('adm', 'g1');
    const r = asAdmin.find((m) => m.user_id === 'r')!;
    expect(r.restriction!.permissions.send_media).toBe(false);
    expect(asAdmin.find((m) => m.user_id === 'x')!.restriction).toBeUndefined();
    const asMember = await c.svc.listGroupMembers('mem', 'g1');
    expect(
      asMember.find((m) => m.user_id === 'r')!.restriction,
    ).toBeUndefined();
    delete process.env.CHAT_GROUP_ADMIN;
    const off = await c.svc.listGroupMembers('adm', 'g1');
    expect(off.find((m) => m.user_id === 'r')!.restriction).toBeUndefined();
  });
});
