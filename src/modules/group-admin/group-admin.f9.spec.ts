/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument, @typescript-eslint/require-await */
import { HttpException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ConversationsService } from '../conversations/conversations.service';
import { TopicsService } from '../topics/topics.service';
import { MessagesService } from '../messages/messages.service';
import { GroupAdminService } from './group-admin.service';
import { AdminLogQueryDto } from './group-admin.model';
import {
  groupAdminEnabled,
  runWithAdminLog,
  writeAdminLog,
} from '../../common/utils/group-admin';

/** P4e F9: the group admin log is written in the action's own transaction, only when CHAT_GROUP_ADMIN=on. */
afterEach(() => delete process.env.CHAT_GROUP_ADMIN);
const on = () => (process.env.CHAT_GROUP_ADMIN = 'on');

const fail = async (p: Promise<unknown>) => {
  const e = await p.then(
    () => null,
    (x: unknown) => x,
  );
  if (!(e instanceof HttpException)) throw e as Error;
  return { status: e.getStatus(), body: e.getResponse() as any };
};

type Role = 'owner' | 'admin' | 'member';
const member = (id: number, user_id: string, role: Role, left_at = null) => ({
  id,
  user_id,
  role,
  left_at,
  nickname: null,
  joined_at: new Date(2026, 0, id),
  user: { id: user_id },
});

function group(type: 'group' | 'direct' = 'group') {
  return {
    id: 7,
    hash: 'g1',
    type,
    name: 'Old',
    description: 'Desc',
    avatar_url: null,
    request_by: null,
    members: [
      member(1, 'own', 'owner'),
      member(2, 'adm', 'admin'),
      member(3, 'mem', 'member'),
      member(4, 'mem2', 'member'),
    ],
  };
}

/** A fake client: every model call is recorded with the client that made it ('db' or 'tx'). */
function fakePrisma(conv = group(), opts: { failLog?: boolean } = {}) {
  const calls: { via: string; op: string; args: any }[] = [];
  const logs: any[] = [];
  const model = (via: string, name: string) =>
    new Proxy(
      {},
      {
        get: (_t, op: string) =>
          jest.fn(async (args: any) => {
            calls.push({ via, op: `${name}.${op}`, args });
            if (name === 'conversation_admin_log' && op === 'createMany') {
              if (opts.failLog) throw new Error('log write failed');
              logs.push(...args.data);
              return { count: args.data.length };
            }
            if (name === 'conversations' && op === 'findUnique') return conv;
            if (name === 'conversations' && op === 'update')
              return { ...conv, ...args.data };
            if (name === 'conversation_members' && op === 'update')
              return {
                ...conv.members.find((m) => m.id === args.where.id),
                ...args.data,
              };
            if (name === 'conversation_topics' && op === 'create')
              return { id: 1, ...args.data, is_closed: false };
            if (name === 'conversation_topics' && op === 'update')
              return {
                id: 1,
                hash: 't1',
                name: 'T',
                emoji: null,
                is_closed: false,
                ...args.data,
              };
            if (name === 'conversation_topics' && op === 'findFirst')
              return {
                id: 1,
                hash: 't1',
                name: 'T',
                emoji: null,
                is_closed: false,
              };
            if (name === 'messages' && op === 'findUnique')
              return {
                id: 9,
                hash: 'm1',
                conversation_id: 7,
                sender_id: 'mem',
                is_pinned: true,
                deleted_at: null,
              };
            if (name === 'messages' && op === 'update')
              return {
                id: 9,
                hash: 'm1',
                sender_id: 'mem',
                type: 'text',
                created_at: new Date(),
                updated_at: new Date(),
                attachments: [],
                reactions: [],
                reads: [],
                deliveries: [],
                mentions: [],
                ...args.data,
              };
            return {};
          }),
      },
    );
  const client = (via: string) =>
    new Proxy({} as any, {
      get: (t, name: string) => {
        if (name === '$transaction')
          return jest.fn(async (fn: any) => {
            calls.push({ via, op: '$transaction', args: null });
            const tx = client('tx');
            if (typeof fn === 'function') return fn(tx);
            return Promise.all(fn);
          });
        if (typeof name !== 'string' || name === 'then') return undefined;
        return (t[name] ??= model(via, name));
      },
    });
  return { prisma: client('db'), calls, logs };
}

const events = () => ({
  broadcastToConversation: jest.fn(),
  leaveConversationRoom: jest.fn(),
  notifyUsers: jest.fn(),
  notifyUser: jest.fn(),
  safeBroadcast: (fn: () => void) => fn(),
});

function conversations(conv = group(), opts: { failLog?: boolean } = {}) {
  const f = fakePrisma(conv, opts);
  const svc = new ConversationsService(
    f.prisma,
    { getFileBaseUrl: async () => '' } as never,
    events() as never,
    {} as never,
  );
  jest.spyOn(svc as any, 'assertAcceptedContacts').mockResolvedValue(undefined);
  jest.spyOn(svc as any, 'assertUsersExist').mockResolvedValue(undefined);
  return { svc, ...f };
}

describe('P4e F9 runWithAdminLog / writeAdminLog', () => {
  it('flag reads only "on" (any case, trimmed)', () => {
    expect(groupAdminEnabled({})).toBe(false);
    expect(groupAdminEnabled({ CHAT_GROUP_ADMIN: 'true' })).toBe(false);
    expect(groupAdminEnabled({ CHAT_GROUP_ADMIN: ' ON ' })).toBe(true);
  });

  it('off: the action runs on the plain client, no transaction, no row', async () => {
    const f = fakePrisma();
    const out = await runWithAdminLog(
      f.prisma,
      async (db) => {
        await db.conversations.update({ where: { id: 7 }, data: {} });
        return 5;
      },
      () => ({ conversation_id: 7, actor_id: 'own', action: 'info_changed' }),
    );
    expect(out).toBe(5);
    expect(f.calls.map((c) => `${c.via}:${c.op}`)).toEqual([
      'db:conversations.update',
    ]);
    expect(f.logs).toEqual([]);
  });

  it('on: action and row go through the same transaction client', async () => {
    on();
    const f = fakePrisma();
    await runWithAdminLog(
      f.prisma,
      (db) => db.conversations.update({ where: { id: 7 }, data: {} }),
      () => ({ conversation_id: 7, actor_id: 'own', action: 'info_changed' }),
    );
    expect(f.calls.map((c) => `${c.via}:${c.op}`)).toEqual([
      'db:$transaction',
      'tx:conversations.update',
      'tx:conversation_admin_log.createMany',
    ]);
  });

  it('a failed log write fails the action (one transaction: it rolls back together)', async () => {
    on();
    const f = fakePrisma(group(), { failLog: true });
    await expect(
      runWithAdminLog(
        f.prisma,
        (db) => db.conversations.update({ where: { id: 7 }, data: {} }),
        () => ({ conversation_id: 7, actor_id: 'own', action: 'info_changed' }),
      ),
    ).rejects.toThrow('log write failed');
  });

  it('null / empty entries write nothing; a missing details is stored as DB null', async () => {
    const f = fakePrisma();
    await writeAdminLog(f.prisma, null);
    await writeAdminLog(f.prisma, []);
    expect(f.calls).toEqual([]);
    await writeAdminLog(f.prisma, {
      conversation_id: 7,
      actor_id: 'own',
      action: 'member_added',
    });
    expect(f.logs[0]).toMatchObject({
      conversation_id: 7,
      actor_id: 'own',
      action: 'member_added',
      target_user_id: null,
    });
  });
});

describe('P4e F9 admin actions write their log row', () => {
  it('group info: only changed fields, old and new values', async () => {
    on();
    const c = conversations();
    await c.svc.updateGroupInfo('adm', 'g1', {
      name: 'New',
      description: 'Desc',
    } as never);
    expect(c.logs).toEqual([
      expect.objectContaining({
        actor_id: 'adm',
        action: 'info_changed',
        details: { old: { name: 'Old' }, new: { name: 'New' } },
      }),
    ]);
  });

  it('group info with nothing changed: no row; flag off: no row, no transaction', async () => {
    on();
    const c = conversations();
    await c.svc.updateGroupInfo('own', 'g1', { name: 'Old' } as never);
    expect(c.logs).toEqual([]);
    delete process.env.CHAT_GROUP_ADMIN;
    const d = conversations();
    await d.svc.updateGroupInfo('own', 'g1', { name: 'New' } as never);
    expect(d.logs).toEqual([]);
    expect(d.calls.some((x) => x.op === '$transaction')).toBe(false);
  });

  it('add members: one member_added row per new member, in the same transaction', async () => {
    on();
    const c = conversations();
    await c.svc.addGroupMembers('adm', 'g1', {
      member_user_ids: ['n1', 'n2', 'mem'],
    } as never);
    expect(c.logs.map((l) => [l.action, l.target_user_id])).toEqual([
      ['member_added', 'n1'],
      ['member_added', 'n2'],
    ]);
    const tx = c.calls.filter((x) => x.via === 'tx').map((x) => x.op);
    expect(tx).toEqual([
      'conversation_members.createMany',
      'conversation_admin_log.createMany',
    ]);
  });

  it('remove by an admin: member_removed; a member leaving: no row', async () => {
    on();
    const c = conversations();
    await c.svc.removeGroupMember('adm', 'g1', 'mem');
    expect(c.logs).toEqual([
      expect.objectContaining({
        actor_id: 'adm',
        action: 'member_removed',
        target_user_id: 'mem',
      }),
    ]);
    const d = conversations();
    await d.svc.removeGroupMember('mem', 'g1', 'mem');
    expect(d.logs).toEqual([]);
  });

  it('the owner leaving hands the group on: role_changed owner_left for the successor', async () => {
    on();
    const c = conversations();
    await c.svc.removeGroupMember('own', 'g1', 'own');
    expect(c.logs).toEqual([
      expect.objectContaining({
        action: 'role_changed',
        target_user_id: 'adm',
        details: { old: 'admin', new: 'owner', reason: 'owner_left' },
      }),
    ]);
  });

  it('role change: role_changed old/new; the same role again: no row', async () => {
    on();
    const c = conversations();
    await c.svc.updateMemberRole('own', 'g1', 'mem', {
      role: 'admin',
    } as never);
    expect(c.logs).toEqual([
      expect.objectContaining({
        action: 'role_changed',
        target_user_id: 'mem',
        details: { old: 'member', new: 'admin' },
      }),
    ]);
    const d = conversations();
    await d.svc.updateMemberRole('own', 'g1', 'mem', {
      role: 'member',
    } as never);
    expect(d.logs).toEqual([]);
  });

  it('refused actions write nothing (member edits info, admin removes the owner)', async () => {
    on();
    const c = conversations();
    expect(
      (await fail(c.svc.updateGroupInfo('mem', 'g1', { name: 'X' } as never)))
        .status,
    ).toBe(403);
    expect(
      (await fail(c.svc.removeGroupMember('adm', 'g1', 'own'))).status,
    ).toBe(403);
    expect(c.logs).toEqual([]);
  });

  it('topics: created, updated (old/new), deleted', async () => {
    on();
    const c = conversations();
    const topics = new TopicsService(
      c.prisma,
      { getFileBaseUrl: async () => '' } as never,
      c.svc,
      events() as never,
    );
    await topics.createTopic('adm', 'g1', { name: 'Plans' } as never);
    await topics.updateTopic('adm', 'g1', 't1', { is_closed: true } as never);
    await topics.deleteTopic('adm', 'g1', 't1');
    expect(c.logs.map((l) => l.action)).toEqual([
      'topic_created',
      'topic_updated',
      'topic_deleted',
    ]);
    expect(c.logs[1].details).toMatchObject({
      topic_hash: 't1',
      old: { is_closed: false },
      new: { is_closed: true },
    });
  });

  it('pin and unpin in a group are logged; in a direct chat they are not', async () => {
    on();
    const mk = (conv: any) => {
      const c = conversations(conv);
      const svc = new MessagesService(
        c.prisma,
        { getFileBaseUrl: async () => '' } as never,
        c.svc,
        events() as never,
        {} as never,
      );
      return { svc, c };
    };
    const g = mk(group());
    await g.svc.pinMessage('mem', 'g1', 'm1');
    await g.svc.unpinMessage('mem', 'g1', 'm1');
    expect(g.c.logs.map((l) => [l.action, l.details])).toEqual([
      ['message_pinned', { message_hash: 'm1' }],
      ['message_unpinned', { message_hash: 'm1' }],
    ]);
    const d = mk(group('direct'));
    await d.svc.pinMessage('mem', 'g1', 'm1');
    expect(d.c.logs).toEqual([]);
  });
});

describe('P4e F9 GET v1/conversations/:hash/admin-log', () => {
  function reader(conv = group(), rows = 0) {
    const all = Array.from({ length: rows }, (_, i) => ({
      id: rows - i,
      action: i % 2 ? 'member_added' : 'info_changed',
      actor_id: 'own',
      target_user_id: null,
      details: null,
      created_at: new Date(),
    }));
    const findMany = jest.fn(async ({ where, take }: any) =>
      all
        .filter((r) => !where.id || r.id < where.id.lt)
        .filter((r) => !where.action || r.action === where.action)
        .slice(0, take),
    );
    const prisma = { conversation_admin_log: { findMany } };
    const convs = new ConversationsService(
      { conversations: { findUnique: async () => conv } } as never,
      {} as never,
      events() as never,
      {} as never,
    );
    return { svc: new GroupAdminService(prisma as never, convs), findMany };
  }

  it('flag off: 404 and no read', async () => {
    const r = reader();
    expect((await fail(r.svc.listAdminLog('own', 'g1', {}))).status).toBe(404);
    expect(r.findMany).not.toHaveBeenCalled();
  });

  it('not a member: 403; a direct chat: 400; a plain member: 403 ADMIN_LOG_DENIED', async () => {
    on();
    const r = reader();
    expect((await fail(r.svc.listAdminLog('stranger', 'g1', {}))).status).toBe(
      403,
    );
    expect(
      (await fail(reader(group('direct')).svc.listAdminLog('own', 'g1', {})))
        .status,
    ).toBe(400);
    const m = await fail(r.svc.listAdminLog('mem', 'g1', {}));
    expect(m.status).toBe(403);
    expect(m.body.code).toBe('ADMIN_LOG_DENIED');
    expect(r.findMany).not.toHaveBeenCalled();
  });

  it('an admin pages newest first with next_before_id; the last page has null', async () => {
    on();
    const r = reader(group(), 5);
    const p1 = await r.svc.listAdminLog('adm', 'g1', { limit: 2 });
    expect(p1.data.map((x) => x.id)).toEqual([5, 4]);
    expect(p1.next_before_id).toBe(4);
    const p3 = await r.svc.listAdminLog('adm', 'g1', {
      limit: 2,
      before_id: 2,
    });
    expect(p3.data.map((x) => x.id)).toEqual([1]);
    expect(p3.next_before_id).toBeNull();
    expect(r.findMany.mock.calls[0][0]).toMatchObject({
      where: { conversation_id: 7 },
      orderBy: { id: 'desc' },
      take: 3,
    });
  });

  it('action filter is passed to the query', async () => {
    on();
    const r = reader(group(), 4);
    const p = await r.svc.listAdminLog('own', 'g1', { action: 'member_added' });
    expect(p.data.every((x) => x.action === 'member_added')).toBe(true);
  });

  it('query bounds: limit 1–100, before_id ≥ 1, action from the list only', async () => {
    const bad = async (q: object) =>
      (await validate(plainToInstance(AdminLogQueryDto, q))).length > 0;
    expect(await bad({ limit: '0' })).toBe(true);
    expect(await bad({ limit: '101' })).toBe(true);
    expect(await bad({ before_id: '0' })).toBe(true);
    expect(await bad({ action: 'drop_table' })).toBe(true);
    expect(
      await bad({ limit: '100', before_id: '9', action: 'role_changed' }),
    ).toBe(false);
  });
});
