/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument, @typescript-eslint/require-await */
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { MessagesService } from '../messages/messages.service';
import { ScheduledMessagesService } from '../messages/scheduled-messages.service';
import { GroupAdminService } from './group-admin.service';
import { SlowModeDto } from './group-admin.model';
import {
  DEFAULT_ADMIN_RIGHTS,
  rightBit,
  slowModeFor,
} from '../../common/utils/group-admin';
import {
  conversations,
  events,
  fail,
  group,
  member,
  on,
} from './group-admin.fakespec';

/** P4e F5 / D10: slow mode (CHAT_GROUP_ADMIN=on; off = no wait, route 404). */
afterEach(() => delete process.env.CHAT_GROUP_ADMIN);

const NOW = new Date('2026-12-08T00:00:00Z');
const slowGroup = (slow: number | null = 60, extra: object = {}) =>
  group('group', { slow_mode_s: slow, ...extra });

function msgs(
  conv: any,
  opts: { slotTaken?: boolean; lastSentAt?: Date } = {},
) {
  const c = conversations(conv, opts);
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
const slotCalls = (c: any) =>
  c.calls.filter((x: any) => x.op === 'conversation_members.updateMany');

describe('P4e F5 who waits', () => {
  it('plain members of a group with slow mode on (flag on) only', () => {
    expect(slowModeFor(slowGroup() as any, 'mem')).toBe(0);
    on();
    expect(slowModeFor(slowGroup() as any, 'mem')).toBe(60);
    expect(slowModeFor(slowGroup() as any, 'adm')).toBe(0);
    expect(slowModeFor(slowGroup() as any, 'own')).toBe(0);
    expect(slowModeFor(slowGroup(null) as any, 'mem')).toBe(0);
    expect(slowModeFor(slowGroup(0) as any, 'mem')).toBe(0);
    expect(
      slowModeFor(group('direct', { slow_mode_s: 60 }) as any, 'mem'),
    ).toBe(0);
    expect(slowModeFor(slowGroup() as any, 'stranger')).toBe(0);
  });
});

describe('P4e F5 claimSlowModeSlot', () => {
  it('claims the slot in one conditional update (last send none or older than the wait)', async () => {
    on();
    const m = msgs(slowGroup());
    await m.svc.claimSlowModeSlot(slowGroup() as any, 'mem', NOW);
    expect(slotCalls(m.c)[0].args).toEqual({
      where: {
        id: 3,
        OR: [
          { last_sent_at: null },
          { last_sent_at: { lte: new Date(NOW.getTime() - 60_000) } },
        ],
      },
      data: { last_sent_at: NOW },
    });
  });

  it('slot taken: 429 SLOW_MODE with retry_after_s (at least 1)', async () => {
    on();
    const m = msgs(slowGroup(), {
      slotTaken: true,
      lastSentAt: new Date(NOW.getTime() - 15_500),
    });
    const r = await fail(
      m.svc.claimSlowModeSlot(slowGroup() as any, 'mem', NOW),
    );
    expect(r.status).toBe(429);
    expect(r.body).toMatchObject({ code: 'SLOW_MODE', retry_after_s: 45 });
    const late = msgs(slowGroup(), { slotTaken: true, lastSentAt: NOW });
    const r2 = await fail(
      late.svc.claimSlowModeSlot(
        slowGroup() as any,
        'mem',
        new Date(NOW.getTime() + 59_900),
      ),
    );
    expect(r2.body.retry_after_s).toBe(1);
  });

  it('no wait: no write (admins, flag off, slow mode off)', async () => {
    on();
    const m = msgs(slowGroup());
    await m.svc.claimSlowModeSlot(slowGroup() as any, 'adm', NOW);
    await m.svc.claimSlowModeSlot(slowGroup(0) as any, 'mem', NOW);
    delete process.env.CHAT_GROUP_ADMIN;
    await m.svc.claimSlowModeSlot(slowGroup() as any, 'mem', NOW);
    expect(slotCalls(m.c)).toEqual([]);
  });
});

describe('P4e F5 send paths', () => {
  const prepared = (conv: any) => ({
    conversation: conv,
    topic: null,
    repliedMessage: null,
    quote: null,
    attachments: [],
    mentions: [],
  });

  it('a send in slow mode with the slot taken: 429 before anything is stored', async () => {
    on();
    const conv = slowGroup();
    const m = msgs(conv, { slotTaken: true, lastSentAt: new Date() });
    jest.spyOn(m.svc, 'prepareSend').mockResolvedValue(prepared(conv) as never);
    const r = await fail(
      m.svc.sendMessage('mem', 'g1', { content: 'hi' } as never),
    );
    expect(r.status).toBe(429);
    expect(m.c.calls.some((x) => x.op === 'messages.create')).toBe(false);
  });

  it('the scheduled timer send does not wait (scheduling is refused under slow mode)', async () => {
    on();
    const conv = slowGroup();
    const m = msgs(conv, { slotTaken: true });
    jest.spyOn(m.svc, 'prepareSend').mockResolvedValue(prepared(conv) as never);
    const claim = jest.spyOn(m.svc, 'claimSlowModeSlot');
    await m.svc
      .sendMessage('mem', 'g1', { content: 'hi' } as never, { scheduled: true })
      .catch(() => undefined);
    expect(claim).not.toHaveBeenCalled();
  });

  it('a forward is a send: 429 in slow mode, nothing stored', async () => {
    on();
    const m = msgs(slowGroup(), { slotTaken: true, lastSentAt: new Date() });
    const r = await fail(
      m.svc.forwardMessage('mem', 'g1', 'm1', {
        target_conversation_hash: 'g1',
      } as never),
    );
    expect(r.body.code).toBe('SLOW_MODE');
    expect(m.c.calls.some((x) => x.op === 'messages.create')).toBe(false);
  });

  it('scheduling: a plain member in slow mode → 403 SLOW_MODE_NO_SCHEDULE; an admin may', async () => {
    on();
    const conv = slowGroup();
    const m = msgs(conv);
    jest.spyOn(m.svc, 'prepareSend').mockResolvedValue(prepared(conv) as never);
    const sched = new ScheduledMessagesService(
      m.c.prisma,
      { getFileBaseUrl: async () => '' } as never,
      events() as never,
      m.svc,
    );
    const dto = {
      content: 'later',
      send_at: new Date(Date.now() + 3_600_000).toISOString(),
    } as never;
    const r = await fail(sched.schedule('mem2', 'g1', dto));
    expect(r.body.code).toBe('SLOW_MODE_NO_SCHEDULE');
    expect(m.c.calls.some((x) => x.op.startsWith('scheduled_messages'))).toBe(
      false,
    );
    expect(() => m.svc.assertMaySchedule(conv as any, 'adm')).not.toThrow();
    delete process.env.CHAT_GROUP_ADMIN;
    expect(() => m.svc.assertMaySchedule(conv as any, 'mem')).not.toThrow();
  });
});

describe('P4e F5 PUT slow-mode and GET admin', () => {
  function admin(conv: any) {
    const c = conversations(conv);
    const ev = events();
    return { svc: new GroupAdminService(c.prisma, c.svc, ev as never), c, ev };
  }

  it('flag off: 404, nothing written', async () => {
    const a = admin(slowGroup(0));
    expect((await fail(a.svc.setSlowMode('own', 'g1', 30))).status).toBe(404);
    expect(a.c.calls.some((x) => x.op === 'conversations.update')).toBe(false);
  });

  it('refusals: member 403, admin without ban_users 403', async () => {
    on();
    expect(
      (await fail(admin(slowGroup(0)).svc.setSlowMode('mem', 'g1', 30))).body
        .code,
    ).toBe('GROUP_RIGHT_DENIED');
    const noBan = group('group', {
      slow_mode_s: 0,
      members: [
        member(1, 'own', 'owner'),
        member(2, 'adm', 'admin', {
          admin_rights: DEFAULT_ADMIN_RIGHTS & ~rightBit('ban_users'),
        }),
      ],
    });
    expect(
      (await fail(admin(noBan).svc.setSlowMode('adm', 'g1', 30))).body,
    ).toMatchObject({
      code: 'GROUP_RIGHT_DENIED',
      right: 'ban_users',
    });
  });

  it('an admin sets it: update + slow_mode_changed in one transaction + group:permissions_updated; 0 stores null', async () => {
    on();
    const a = admin(slowGroup(0));
    expect(await a.svc.setSlowMode('adm', 'g1', 30)).toEqual({
      slow_mode_s: 30,
    });
    expect(a.c.calls.filter((x) => x.via === 'tx').map((x) => x.op)).toEqual([
      'conversations.update',
      'conversation_admin_log.createMany',
    ]);
    expect(a.c.logs[0]).toMatchObject({
      action: 'slow_mode_changed',
      details: { old: 0, new: 30 },
    });
    expect(a.ev.broadcastToConversation).toHaveBeenCalledWith(
      'g1',
      expect.any(Array),
      'group:permissions_updated',
      expect.objectContaining({ slow_mode_s: 30 }),
    );
    const b = admin(slowGroup(60));
    await b.svc.setSlowMode('own', 'g1', 0);
    expect(
      b.c.calls.find((x) => x.op === 'conversations.update')!.args.data,
    ).toEqual({
      slow_mode_s: null,
    });
  });

  it('the same value again: no write, no event', async () => {
    on();
    const a = admin(slowGroup(60));
    await a.svc.setSlowMode('own', 'g1', 60);
    expect(a.c.calls.some((x) => x.op === 'conversations.update')).toBe(false);
    expect(a.ev.broadcastToConversation).not.toHaveBeenCalled();
  });

  it('GET admin: a plain member sees the slow mode and their own wait; an admin waits 0', async () => {
    on();
    const conv = group('group', {
      slow_mode_s: 60,
      members: [
        member(1, 'own', 'owner'),
        member(2, 'adm', 'admin', { last_sent_at: NOW }),
        member(3, 'mem', 'member', {
          last_sent_at: new Date(NOW.getTime() - 20_000),
        }),
      ],
    });
    const a = admin(conv);
    const v = await a.svc.adminView('mem', 'g1', NOW);
    expect(v).toMatchObject({ slow_mode_s: 60, my_slow_mode_wait_s: 40 });
    expect((await a.svc.adminView('adm', 'g1', NOW)).my_slow_mode_wait_s).toBe(
      0,
    );
    expect(
      (await a.svc.adminView('mem', 'g1', new Date(NOW.getTime() + 60_000)))
        .my_slow_mode_wait_s,
    ).toBe(0);
  });

  it('body: only the listed steps', async () => {
    const bad = async (b: object) =>
      (await validate(plainToInstance(SlowModeDto, b))).length > 0;
    for (const ok of [0, 10, 30, 60, 300, 900, 3600])
      expect(await bad({ seconds: ok })).toBe(false);
    for (const no of [5, -10, 7200, '30', null, 30.5])
      expect(await bad({ seconds: no })).toBe(true);
    expect(await bad({})).toBe(true);
  });
});
