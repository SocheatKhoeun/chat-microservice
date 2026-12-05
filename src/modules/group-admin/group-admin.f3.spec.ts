/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument, @typescript-eslint/require-await */
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { TopicsService } from '../topics/topics.service';
import { MessagesService } from '../messages/messages.service';
import { GroupMemberDto } from '../conversations/conversations.model';
import { GroupAdminService } from './group-admin.service';
import { SetAdminRightsDto, SetMemberPermsDto } from './group-admin.model';
import {
  ALL_ADMIN_RIGHTS,
  ALL_MEMBER_PERMS,
  DEFAULT_ADMIN_RIGHTS,
  DEFAULT_MEMBER_PERMS,
  MEMBER_PERMS,
  deniedNow,
  patchMask,
  permBit,
  permsOf,
  permsView,
  rightBit,
  rightsOf,
  rightsView,
} from '../../common/utils/group-admin';
import {
  conversations,
  events,
  fail,
  group,
  member,
  on,
} from './group-admin.fakespec';

/** P4e F3: admin rights and member permissions (CHAT_GROUP_ADMIN=on; off = the checks from before). */
afterEach(() => delete process.env.CHAT_GROUP_ADMIN);

const without = (all: number, bit: number) => all & ~bit;
/** A group whose admin 'adm' has these rights and whose members have these permissions. */
const g = (
  opts: {
    adminRights?: number | null;
    perms?: number | null;
    extraMembers?: any[];
    type?: 'group' | 'direct';
  } = {},
) =>
  group(opts.type ?? 'group', {
    member_perms: opts.perms ?? null,
    members: [
      member(1, 'own', 'owner'),
      member(2, 'adm', 'admin', {
        admin_rights: opts.adminRights ?? null,
        promoted_by: 'own',
      }),
      member(3, 'mem', 'member'),
      member(4, 'mem2', 'member'),
      ...(opts.extraMembers ?? []),
    ],
  });

describe('P4e F3 masks', () => {
  it('owner all, admin default = all but add_admins, member none; a left member none', () => {
    expect(rightsOf({ role: 'owner' })).toBe(ALL_ADMIN_RIGHTS);
    expect(rightsOf({ role: 'admin' })).toBe(DEFAULT_ADMIN_RIGHTS);
    expect(DEFAULT_ADMIN_RIGHTS & rightBit('add_admins')).toBe(0);
    expect(
      rightsOf({ role: 'admin', admin_rights: rightBit('ban_users') }),
    ).toBe(rightBit('ban_users'));
    expect(rightsOf({ role: 'member', admin_rights: ALL_ADMIN_RIGHTS })).toBe(
      0,
    );
    expect(rightsOf({ role: 'owner', left_at: new Date() })).toBe(0);
  });

  it('member defaults: send all + embed + pin; no invite, no info change', () => {
    const v = permsView(DEFAULT_MEMBER_PERMS);
    expect(v).toEqual({
      send_messages: true,
      send_media: true,
      send_stickers: true,
      send_polls: true,
      embed_links: true,
      pin_messages: true,
      invite_users: false,
      change_info: false,
    });
    expect(permsOf({}, { role: 'admin' })).toBe(ALL_MEMBER_PERMS);
    expect(permsOf({ member_perms: 0 }, { role: 'owner' })).toBe(
      ALL_MEMBER_PERMS,
    );
  });

  it('a restriction takes permissions away until it runs out', () => {
    const now = new Date('2026-12-08T00:00:00Z');
    const m = {
      role: 'member',
      denied_perms: permBit('send_media'),
      restricted_until: new Date('2026-12-09T00:00:00Z'),
    };
    expect(deniedNow(m, now)).toBe(permBit('send_media'));
    expect(permsOf({}, m, now) & permBit('send_media')).toBe(0);
    expect(deniedNow(m, new Date('2026-12-10T00:00:00Z'))).toBe(0);
    expect(deniedNow({ ...m, restricted_until: null }, now)).toBe(
      permBit('send_media'),
    );
  });

  it('patchMask changes only the keys sent and ignores unknown keys', () => {
    const m = patchMask(MEMBER_PERMS, DEFAULT_MEMBER_PERMS, {
      send_media: false,
      change_info: true,
      bogus: true,
      send_polls: undefined,
    });
    expect(permsView(m)).toMatchObject({
      send_media: false,
      change_info: true,
      send_polls: true,
      send_messages: true,
    });
  });

  it('GroupMemberDto: rights for owner/admin only when on', () => {
    const adm = member(2, 'adm', 'admin', {
      admin_rights: rightBit('ban_users'),
    });
    expect(new GroupMemberDto(adm as never).rights).toBeUndefined();
    on();
    expect(new GroupMemberDto(adm as never).rights).toEqual(
      rightsView(rightBit('ban_users')),
    );
    expect(
      new GroupMemberDto(member(3, 'mem', 'member') as never).rights,
    ).toBeUndefined();
  });
});

describe('P4e F3 group actions check rights', () => {
  it('flag off: as before (member 403, admin with no rights set still allowed)', async () => {
    const c = conversations(g({ adminRights: 0 }));
    expect(
      (await fail(c.svc.updateGroupInfo('mem', 'g1', { name: 'X' } as never)))
        .status,
    ).toBe(403);
    await c.svc.updateGroupInfo('adm', 'g1', { name: 'X' } as never);
  });

  it('info: admin without change_info → 403 GROUP_RIGHT_DENIED; member allowed only when the group grants change_info', async () => {
    on();
    const noInfo = without(DEFAULT_ADMIN_RIGHTS, rightBit('change_info'));
    const r = await fail(
      conversations(g({ adminRights: noInfo })).svc.updateGroupInfo(
        'adm',
        'g1',
        { name: 'X' } as never,
      ),
    );
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({
      code: 'GROUP_RIGHT_DENIED',
      right: 'change_info',
    });
    const m = await fail(
      conversations(g()).svc.updateGroupInfo('mem', 'g1', {
        name: 'X',
      } as never),
    );
    expect(m.body.code).toBe('GROUP_RIGHT_DENIED');
    await conversations(
      g({ perms: DEFAULT_MEMBER_PERMS | permBit('change_info') }),
    ).svc.updateGroupInfo('mem', 'g1', { name: 'X' } as never);
  });

  it('add members: admin without invite_users → 403; member with invite_users allowed', async () => {
    on();
    const r = await fail(
      conversations(
        g({
          adminRights: without(DEFAULT_ADMIN_RIGHTS, rightBit('invite_users')),
        }),
      ).svc.addGroupMembers('adm', 'g1', { member_user_ids: ['n1'] } as never),
    );
    expect(r.body).toMatchObject({
      code: 'GROUP_RIGHT_DENIED',
      right: 'invite_users',
    });
    await conversations(
      g({ perms: DEFAULT_MEMBER_PERMS | permBit('invite_users') }),
    ).svc.addGroupMembers('mem', 'g1', { member_user_ids: ['n1'] } as never);
  });

  it('remove: admin without ban_users → 403; the owner → 403; an admin by an admin → 403; member never', async () => {
    on();
    const r = await fail(
      conversations(
        g({
          adminRights: without(DEFAULT_ADMIN_RIGHTS, rightBit('ban_users')),
        }),
      ).svc.removeGroupMember('adm', 'g1', 'mem'),
    );
    expect(r.body).toMatchObject({
      code: 'GROUP_RIGHT_DENIED',
      right: 'ban_users',
    });
    const c = conversations(g({ extraMembers: [member(5, 'adm2', 'admin')] }));
    expect(
      (await fail(c.svc.removeGroupMember('adm', 'g1', 'own'))).status,
    ).toBe(403);
    expect(
      (await fail(c.svc.removeGroupMember('adm', 'g1', 'adm2'))).status,
    ).toBe(403);
    expect(
      (await fail(c.svc.removeGroupMember('mem', 'g1', 'mem2'))).status,
    ).toBe(403);
    expect(c.logs).toEqual([]);
  });

  it('topics: admin without manage_topics → 403', async () => {
    on();
    const c = conversations(
      g({
        adminRights: without(DEFAULT_ADMIN_RIGHTS, rightBit('manage_topics')),
      }),
    );
    const topics = new TopicsService(
      c.prisma,
      { getFileBaseUrl: async () => '' } as never,
      c.svc,
      events() as never,
    );
    const r = await fail(
      topics.createTopic('adm', 'g1', { name: 'X' } as never),
    );
    expect(r.body).toMatchObject({
      code: 'GROUP_RIGHT_DENIED',
      right: 'manage_topics',
    });
  });
});

describe('P4e F3 roles (PATCH members/:user_id)', () => {
  const addAdmins = DEFAULT_ADMIN_RIGHTS | rightBit('add_admins');

  it('an admin without add_admins: 403 as before; with the flag off add_admins does nothing', async () => {
    on();
    expect(
      (
        await fail(
          conversations(g()).svc.updateMemberRole('adm', 'g1', 'mem', {
            role: 'admin',
          } as never),
        )
      ).status,
    ).toBe(403);
    delete process.env.CHAT_GROUP_ADMIN;
    expect(
      (
        await fail(
          conversations(g({ adminRights: addAdmins })).svc.updateMemberRole(
            'adm',
            'g1',
            'mem',
            { role: 'admin' } as never,
          ),
        )
      ).status,
    ).toBe(403);
  });

  it('an admin with add_admins promotes a member: promoted_by = them, rights = default ∩ their own', async () => {
    on();
    const mine = addAdmins & ~rightBit('delete_messages');
    const c = conversations(g({ adminRights: mine }));
    await c.svc.updateMemberRole('adm', 'g1', 'mem', {
      role: 'admin',
    } as never);
    const up = c.calls.find((x) => x.op === 'conversation_members.update');
    expect(up!.args.data).toEqual({
      role: 'admin',
      promoted_by: 'adm',
      admin_rights: DEFAULT_ADMIN_RIGHTS & mine,
    });
    expect(up!.args.data.admin_rights & rightBit('delete_messages')).toBe(0);
  });

  it('the owner promotes: rights null (default); demotes: rights and promoter cleared', async () => {
    on();
    const c = conversations(g());
    await c.svc.updateMemberRole('own', 'g1', 'mem', {
      role: 'admin',
    } as never);
    await c.svc.updateMemberRole('own', 'g1', 'adm', {
      role: 'member',
    } as never);
    const ups = c.calls.filter((x) => x.op === 'conversation_members.update');
    expect(ups[0].args.data).toEqual({
      role: 'admin',
      promoted_by: 'own',
      admin_rights: null,
    });
    expect(ups[1].args.data).toEqual({
      role: 'member',
      promoted_by: null,
      admin_rights: null,
    });
  });

  it('an admin demotes only admins they promoted: ROLE_TARGET_DENIED otherwise, and for the owner', async () => {
    on();
    const c = conversations(
      g({
        adminRights: addAdmins,
        extraMembers: [
          member(5, 'mine', 'admin', { promoted_by: 'adm' }),
          member(6, 'theirs', 'admin', { promoted_by: 'own' }),
        ],
      }),
    );
    await c.svc.updateMemberRole('adm', 'g1', 'mine', {
      role: 'member',
    } as never);
    const t = await fail(
      c.svc.updateMemberRole('adm', 'g1', 'theirs', {
        role: 'member',
      } as never),
    );
    expect(t.body.code).toBe('ROLE_TARGET_DENIED');
    const o = await fail(
      c.svc.updateMemberRole('adm', 'g1', 'own', { role: 'member' } as never),
    );
    expect(o.body.code).toBe('ROLE_TARGET_DENIED');
  });

  it('role owner through this route: 403 ROLE_OWNER_DENIED (even for the owner); flag off: as before', async () => {
    on();
    const r = await fail(
      conversations(g()).svc.updateMemberRole('own', 'g1', 'mem', {
        role: 'owner',
      } as never),
    );
    expect(r.body.code).toBe('ROLE_OWNER_DENIED');
    delete process.env.CHAT_GROUP_ADMIN;
    await conversations(g()).svc.updateMemberRole('own', 'g1', 'mem', {
      role: 'owner',
    } as never);
  });
});

describe('P4e F3 messages: send permissions, links, pins, deleting others', () => {
  function msgs(conv: any, sender?: string) {
    const c = conversations(conv, { sender });
    const svc = new MessagesService(
      c.prisma,
      { getFileBaseUrl: async () => '' } as never,
      c.svc,
      events() as never,
      {} as never,
    );
    jest.spyOn(svc, 'assertDirectNotBlocked').mockResolvedValue(undefined);
    return { svc, c };
  }

  it('send: member without send_messages → 403 PERMISSION_DENIED send_messages (before anything else)', async () => {
    on();
    const m = msgs(
      g({ perms: without(DEFAULT_MEMBER_PERMS, permBit('send_messages')) }),
    );
    const r = await fail(
      m.svc.prepareSend('mem', 'g1', { content: 'hi' } as never),
    );
    expect(r.body).toMatchObject({
      code: 'PERMISSION_DENIED',
      permission: 'send_messages',
    });
  });

  it('send: attachments need send_media, stickers send_stickers, polls send_polls', async () => {
    on();
    const cases: [string, any, any][] = [
      ['send_media', { content: 'x', attachments: [{ path: 'p' }] }, {}],
      ['send_stickers', { content: 'x' }, { sticker: true }],
      ['send_polls', { content: 'x' }, { poll: true }],
    ];
    for (const [perm, dto, kind] of cases) {
      const m = msgs(
        g({ perms: without(DEFAULT_MEMBER_PERMS, permBit(perm as never)) }),
      );
      const r = await fail(
        m.svc.prepareSend('mem', 'g1', dto, undefined, kind),
      );
      expect(r.body).toMatchObject({
        code: 'PERMISSION_DENIED',
        permission: perm,
      });
    }
  });

  it('send: owner/admins, direct chats and flag off are never limited', () => {
    on();
    const c = conversations(g({ perms: 0 }));
    expect(() =>
      c.svc.assertCanSend(g({ perms: 0 }) as any, 'adm', ['send_media']),
    ).not.toThrow();
    expect(() =>
      c.svc.assertCanSend(g({ perms: 0 }) as any, 'own', ['send_polls']),
    ).not.toThrow();
    expect(() =>
      c.svc.assertCanSend(g({ perms: 0, type: 'direct' }) as any, 'mem', []),
    ).not.toThrow();
    expect(() =>
      c.svc.assertCanSend(g({ perms: 0 }) as any, 'mem', []),
    ).toThrow();
    delete process.env.CHAT_GROUP_ADMIN;
    expect(() =>
      c.svc.assertCanSend(g({ perms: 0 }) as any, 'mem', ['send_media']),
    ).not.toThrow();
  });

  it('a restricted member is refused what the restriction took away', () => {
    on();
    const conv = g({
      extraMembers: [
        member(7, 'r', 'member', {
          denied_perms: permBit('send_media'),
          restricted_until: new Date(Date.now() + 60_000),
        }),
      ],
    });
    const c = conversations(conv);
    expect(() => c.svc.assertCanSend(conv as any, 'r', [])).not.toThrow();
    expect(() =>
      c.svc.assertCanSend(conv as any, 'r', ['send_media']),
    ).toThrow();
  });

  it('links: no preview when the member may not embed links (flag off / admins / direct: preview)', () => {
    on();
    const noLinks = g({
      perms: without(DEFAULT_MEMBER_PERMS, permBit('embed_links')),
    });
    const m = msgs(noLinks);
    expect((m.svc as any).mayEmbedLinks(noLinks, 'mem')).toBe(false);
    expect((m.svc as any).mayEmbedLinks(noLinks, 'adm')).toBe(true);
    expect(
      (m.svc as any).mayEmbedLinks(g({ perms: 0, type: 'direct' }), 'mem'),
    ).toBe(true);
    delete process.env.CHAT_GROUP_ADMIN;
    expect((m.svc as any).mayEmbedLinks(noLinks, 'mem')).toBe(true);
  });

  it('pin: member when the group takes pin_messages away → 403; admin without pin_messages → 403; direct: allowed', async () => {
    on();
    const a = await fail(
      msgs(
        g({ perms: without(DEFAULT_MEMBER_PERMS, permBit('pin_messages')) }),
      ).svc.pinMessage('mem', 'g1', 'm1'),
    );
    expect(a.body).toMatchObject({
      code: 'GROUP_RIGHT_DENIED',
      right: 'pin_messages',
    });
    const b = await fail(
      msgs(
        g({
          adminRights: without(DEFAULT_ADMIN_RIGHTS, rightBit('pin_messages')),
        }),
      ).svc.unpinMessage('adm', 'g1', 'm1'),
    );
    expect(b.body).toMatchObject({
      code: 'GROUP_RIGHT_DENIED',
      right: 'pin_messages',
    });
    await msgs(g({ perms: 0, type: 'direct' })).svc.pinMessage(
      'mem',
      'g1',
      'm1',
    );
  });

  it("delete another's message: admin with delete_messages → erased + message_deleted in one transaction", async () => {
    on();
    const m = msgs(g(), 'mem');
    await m.svc.deleteMessage('adm', 'g1', 'm1');
    expect(m.c.logs).toEqual([
      expect.objectContaining({
        action: 'message_deleted',
        actor_id: 'adm',
        target_user_id: 'mem',
        details: { message_hash: 'm1' },
      }),
    ]);
    expect(m.c.calls.filter((x) => x.via === 'tx').map((x) => x.op)).toEqual([
      'message_attachments.deleteMany',
      'message_mentions.deleteMany',
      'messages.update',
      'conversation_admin_log.createMany',
    ]);
  });

  it("delete another's message refused: no right, a plain member, the owner's message, a direct chat, flag off", async () => {
    on();
    expect(
      (
        await fail(
          msgs(
            g({
              adminRights: without(
                DEFAULT_ADMIN_RIGHTS,
                rightBit('delete_messages'),
              ),
            }),
            'mem',
          ).svc.deleteMessage('adm', 'g1', 'm1'),
        )
      ).status,
    ).toBe(403);
    expect(
      (await fail(msgs(g(), 'mem2').svc.deleteMessage('mem', 'g1', 'm1')))
        .status,
    ).toBe(403);
    const o = await fail(msgs(g(), 'own').svc.deleteMessage('adm', 'g1', 'm1'));
    expect(o.body.code).toBe('DELETE_TARGET_DENIED');
    expect(
      (
        await fail(
          msgs(g({ type: 'direct' }), 'mem').svc.deleteMessage(
            'adm',
            'g1',
            'm1',
          ),
        )
      ).status,
    ).toBe(403);
    delete process.env.CHAT_GROUP_ADMIN;
    const off = msgs(g(), 'mem');
    expect((await fail(off.svc.deleteMessage('adm', 'g1', 'm1'))).status).toBe(
      403,
    );
    expect(off.c.logs).toEqual([]);
  });

  it('own messages are not logged; the owner deleting an admin message is', async () => {
    on();
    const m = msgs(g(), 'adm');
    await m.svc.deleteMessage('adm', 'g1', 'm1');
    expect(m.c.logs).toEqual([]);
    const o = msgs(g(), 'adm');
    await o.svc.deleteMessage('own', 'g1', 'm1');
    expect(o.c.logs[0].action).toBe('message_deleted');
  });
});

describe('P4e F3 routes: GET admin, PUT permissions, PUT admin-rights', () => {
  function admin(conv: any = g()) {
    const c = conversations(conv);
    const ev = events();
    return {
      svc: new GroupAdminService(c.prisma, c.svc, ev as never),
      c,
      ev,
    };
  }

  it('flag off: every route 404, nothing written', async () => {
    const a = admin();
    expect((await fail(a.svc.adminView('mem', 'g1'))).status).toBe(404);
    expect(
      (await fail(a.svc.setMemberPerms('own', 'g1', { send_media: false })))
        .status,
    ).toBe(404);
    expect(
      (
        await fail(
          a.svc.setAdminRights('own', 'g1', 'adm', { ban_users: false }),
        )
      ).status,
    ).toBe(404);
    expect(a.c.calls.filter((x) => x.op.endsWith('update'))).toEqual([]);
  });

  it('GET admin: a member sees the group permissions and own empty rights; a direct chat 400; a stranger 403', async () => {
    on();
    const a = admin(
      g({ perms: without(DEFAULT_MEMBER_PERMS, permBit('send_polls')) }),
    );
    const v = await a.svc.adminView('mem', 'g1');
    expect(v.permissions.send_polls).toBe(false);
    expect(v.my_permissions.send_polls).toBe(false);
    expect(Object.values(v.my_rights).some(Boolean)).toBe(false);
    expect(v).toMatchObject({
      my_role: 'member',
      slow_mode_s: 0,
      my_slow_mode_wait_s: 0,
      my_restricted_until: null,
    });
    const o = await a.svc.adminView('own', 'g1');
    expect(Object.values(o.my_rights).every(Boolean)).toBe(true);
    expect(o.my_permissions.send_polls).toBe(true);
    expect(
      (await fail(admin(g({ type: 'direct' })).svc.adminView('mem', 'g1')))
        .status,
    ).toBe(400);
    expect((await fail(a.svc.adminView('stranger', 'g1'))).status).toBe(403);
  });

  it('PUT permissions: member 403; admin without ban_users 403; admin with it: update + log in one transaction + event', async () => {
    on();
    expect(
      (
        await fail(
          admin().svc.setMemberPerms('mem', 'g1', { send_media: false }),
        )
      ).body.code,
    ).toBe('GROUP_RIGHT_DENIED');
    expect(
      (
        await fail(
          admin(
            g({
              adminRights: without(DEFAULT_ADMIN_RIGHTS, rightBit('ban_users')),
            }),
          ).svc.setMemberPerms('adm', 'g1', { send_media: false }),
        )
      ).body,
    ).toMatchObject({ code: 'GROUP_RIGHT_DENIED', right: 'ban_users' });
    const a = admin();
    const out = await a.svc.setMemberPerms('adm', 'g1', { send_media: false });
    expect(out.permissions.send_media).toBe(false);
    expect(a.c.calls.filter((x) => x.via === 'tx').map((x) => x.op)).toEqual([
      'conversations.update',
      'conversation_admin_log.createMany',
    ]);
    expect(a.c.logs[0]).toMatchObject({ action: 'permissions_changed' });
    expect(a.c.logs[0].details.old.send_media).toBe(true);
    expect(a.c.logs[0].details.new.send_media).toBe(false);
    expect(a.ev.broadcastToConversation).toHaveBeenCalledWith(
      'g1',
      expect.any(Array),
      'group:permissions_updated',
      expect.objectContaining({ conversation_hash: 'g1', slow_mode_s: 0 }),
    );
  });

  it('PUT permissions with nothing changed: no write, no event', async () => {
    on();
    const a = admin();
    await a.svc.setMemberPerms('own', 'g1', { send_media: true });
    expect(a.c.calls.some((x) => x.op === 'conversations.update')).toBe(false);
    expect(a.ev.broadcastToConversation).not.toHaveBeenCalled();
  });

  it('PUT admin-rights refusals: member, self, unknown target, not an admin, not promoted by me, a right I lack', async () => {
    on();
    const addAdmins = rightBit('add_admins') | rightBit('ban_users');
    const conv = g({
      adminRights: addAdmins,
      extraMembers: [
        member(5, 'mine', 'admin', { promoted_by: 'adm' }),
        member(6, 'theirs', 'admin', { promoted_by: 'own' }),
      ],
    });
    const a = admin(conv);
    expect(
      (
        await fail(
          a.svc.setAdminRights('mem', 'g1', 'mine', { ban_users: false }),
        )
      ).body,
    ).toMatchObject({
      code: 'GROUP_RIGHT_DENIED',
      right: 'add_admins',
    });
    expect(
      (
        await fail(
          a.svc.setAdminRights('adm', 'g1', 'adm', { ban_users: false }),
        )
      ).body.code,
    ).toBe('RIGHTS_SELF');
    expect(
      (
        await fail(
          a.svc.setAdminRights('adm', 'g1', 'ghost', { ban_users: false }),
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await fail(
          a.svc.setAdminRights('adm', 'g1', 'mem', { ban_users: false }),
        )
      ).body.code,
    ).toBe('RIGHTS_NOT_ADMIN');
    expect(
      (
        await fail(
          a.svc.setAdminRights('adm', 'g1', 'theirs', { ban_users: false }),
        )
      ).body.code,
    ).toBe('ROLE_TARGET_DENIED');
    expect(
      (
        await fail(
          a.svc.setAdminRights('adm', 'g1', 'own', { ban_users: false }),
        )
      ).body.code,
    ).toBe('RIGHTS_NOT_ADMIN');
    // 'mine' has the default (incl. delete_messages, which 'adm' lacks): taking it away is above own rights too
    expect(
      (
        await fail(
          a.svc.setAdminRights('adm', 'g1', 'mine', { delete_messages: false }),
        )
      ).body.code,
    ).toBe('RIGHTS_ABOVE_OWN');
    expect(a.c.logs).toEqual([]);
  });

  it('PUT admin-rights: the promoter within own rights, and the owner for anyone; logged with old/new; event', async () => {
    on();
    const conv = g({
      adminRights: DEFAULT_ADMIN_RIGHTS | rightBit('add_admins'),
      extraMembers: [member(5, 'mine', 'admin', { promoted_by: 'adm' })],
    });
    const a = admin(conv);
    const r = await a.svc.setAdminRights('adm', 'g1', 'mine', {
      ban_users: false,
    });
    expect(r.rights.ban_users).toBe(false);
    expect(a.c.logs[0]).toMatchObject({
      action: 'admin_rights_changed',
      target_user_id: 'mine',
    });
    const o = admin(g());
    const r2 = await o.svc.setAdminRights('own', 'g1', 'adm', {
      add_admins: true,
    });
    expect(r2.rights.add_admins).toBe(true);
    expect(o.ev.broadcastToConversation).toHaveBeenCalledWith(
      'g1',
      expect.any(Array),
      'member:rights_updated',
      expect.objectContaining({ user_id: 'adm' }),
    );
  });

  it('bodies: booleans only, the object is required', async () => {
    const bad = async (cls: any, body: object) =>
      (await validate(plainToInstance(cls, body))).length > 0;
    expect(await bad(SetMemberPermsDto, {})).toBe(true);
    expect(
      await bad(SetMemberPermsDto, { permissions: { send_media: 'no' } }),
    ).toBe(true);
    expect(
      await bad(SetMemberPermsDto, { permissions: { send_media: false } }),
    ).toBe(false);
    expect(await bad(SetAdminRightsDto, { rights: 'all' })).toBe(true);
    expect(await bad(SetAdminRightsDto, { rights: { add_admins: 1 } })).toBe(
      true,
    );
    expect(await bad(SetAdminRightsDto, { rights: { add_admins: true } })).toBe(
      false,
    );
  });
});
