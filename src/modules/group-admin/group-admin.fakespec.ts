/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument, @typescript-eslint/require-await */
/** P4e spec helpers (not a spec: jest skips it, the build excludes it). */
import { HttpException } from '@nestjs/common';
import { ConversationsService } from '../conversations/conversations.service';

export const on = () => (process.env.CHAT_GROUP_ADMIN = 'on');

export const fail = async (p: Promise<unknown>) => {
  const e = await p.then(
    () => null,
    (x: unknown) => x,
  );
  if (!(e instanceof HttpException)) throw e as Error;
  return { status: e.getStatus(), body: e.getResponse() as any };
};

export type Role = 'owner' | 'admin' | 'member';
export const member = (
  id: number,
  user_id: string,
  role: Role,
  extra: Record<string, unknown> = {},
) => ({
  id,
  user_id,
  role,
  left_at: null as Date | null,
  admin_rights: null as number | null,
  promoted_by: null as string | null,
  nickname: null,
  joined_at: new Date(2026, 0, id),
  user: { id: user_id },
  ...extra,
});

export function group(
  type: 'group' | 'direct' = 'group',
  extra: Record<string, unknown> = {},
) {
  return {
    member_perms: null as number | null,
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
    ...extra,
  };
}

/** A fake client: every model call is recorded with the client that made it ('db' or 'tx'). */
export function fakePrisma(
  conv: any = group(),
  opts: {
    failLog?: boolean;
    sender?: string;
    slotTaken?: boolean;
    lastSentAt?: Date;
  } = {},
) {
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
            if (name === 'conversation_members' && op === 'updateMany')
              return { count: opts.slotTaken ? 0 : 1 };
            if (name === 'conversation_members' && op === 'findUnique')
              return { last_sent_at: opts.lastSentAt ?? null };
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
                sender_id: opts.sender ?? 'mem',
                is_pinned: true,
                deleted_at: null,
                attachments: [],
                sticker_id: null,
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

export const events = () => ({
  broadcastToConversation: jest.fn(),
  leaveConversationRoom: jest.fn(),
  notifyUsers: jest.fn(),
  notifyUser: jest.fn(),
  safeBroadcast: (fn: () => void) => fn(),
});

export function conversations(
  conv: any = group(),
  opts: {
    failLog?: boolean;
    sender?: string;
    slotTaken?: boolean;
    lastSentAt?: Date;
  } = {},
) {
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
