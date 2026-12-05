// Test harness shared by the calls specs (C0, C1): an in-memory calls / call_participants store behind the
// Prisma calls CallsService makes, with the events it broadcasts. Not a spec: jest only runs *.spec.ts.
/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/require-await */
import { CallsService } from './calls.service';

export type Conv = {
  id: number;
  hash: string;
  type: 'direct' | 'group';
  members: { user_id: string; left_at?: Date | null }[];
};

export function harness(
  conv: Conv,
  blockedPairs: [string, string][] = [],
  callMissed?: unknown,
) {
  const events: { users: string[]; event: string; payload: unknown }[] = [];
  const store = {
    calls: [] as Record<string, unknown>[],
    participants: [] as Record<string, unknown>[],
  };
  const matches = (
    row: Record<string, unknown>,
    where: Record<string, unknown>,
  ) =>
    Object.entries(where).every(([k, v]) =>
      v && typeof v === 'object' && 'in' in v
        ? (v as { in: unknown[] }).in.includes(row[k])
        : row[k] === v,
    );
  const withParts = (c: Record<string, unknown>) => ({
    ...c,
    participants: store.participants
      .filter((p) => p.call_id === c.id)
      .map((p) => ({ ...p })),
    conversation: { hash: conv.hash, type: conv.type },
  });
  const prisma = {
    calls: {
      findFirst: jest.fn(
        async ({ where }: { where: Record<string, unknown> }) =>
          store.calls.find((c) => matches(c, where)) ?? null,
      ),
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: store.calls.length + 1, ended_at: null, ...data };
        store.calls.push(row);
        return row;
      }),
      findUniqueOrThrow: jest.fn(async ({ where }: { where: { id: number } }) =>
        withParts(store.calls.find((c) => c.id === where.id)!),
      ),
      findUnique: jest.fn(async ({ where }: { where: { hash: string } }) => {
        const c = store.calls.find((x) => x.hash === where.hash);
        return c ? withParts(c) : null;
      }),
      updateMany: jest.fn(
        async ({
          where,
          data,
        }: {
          where: Record<string, unknown>;
          data: Record<string, unknown>;
        }) => {
          const rows = store.calls.filter((c) => matches(c, where));
          rows.forEach((r) => Object.assign(r, data));
          return { count: rows.length };
        },
      ),
      update: jest.fn(
        async ({
          where,
          data,
        }: {
          where: { id: number };
          data: Record<string, unknown>;
        }) =>
          Object.assign(
            store.calls.find((c) => c.id === where.id)!,
            data,
          ),
      ),
    },
    call_participants: {
      createMany: jest.fn(
        async ({ data }: { data: Record<string, unknown>[] }) => {
          data.forEach((d) =>
            store.participants.push({
              id: store.participants.length + 1,
              ...d,
            }),
          );
          return { count: data.length };
        },
      ),
      updateMany: jest.fn(
        async ({
          where,
          data,
        }: {
          where: Record<string, unknown>;
          data: Record<string, unknown>;
        }) => {
          const rows = store.participants.filter((p) => matches(p, where));
          rows.forEach((r) => Object.assign(r, data));
          return { count: rows.length };
        },
      ),
      update: jest.fn(
        async ({
          where,
          data,
        }: {
          where: { id: number };
          data: Record<string, unknown>;
        }) =>
          Object.assign(
            store.participants.find((p) => p.id === where.id)!,
            data,
          ),
      ),
    },
    $transaction: jest.fn(async (arg: unknown) =>
      typeof arg === 'function'
        ? (arg as (tx: unknown) => unknown)(prisma)
        : Promise.all(arg as unknown[]),
    ),
  };
  const conversations = {
    assertMembership: jest.fn(async () => ({ ...conv, request_by: null })),
    assertNotPendingRequester: jest.fn(),
  };
  const chatEvents = {
    safeBroadcast: (fn: () => void) => fn(),
    notifyUsers: (users: string[], event: string, payload: unknown) =>
      events.push({ users, event, payload }),
    notifyUser: (user: string, event: string, payload: unknown) =>
      events.push({ users: [user], event, payload }),
  };
  const blocks = {
    isBlockedEitherWay: jest.fn(async (a: string, b: string) =>
      blockedPairs.some(
        ([x, y]) => (x === a && y === b) || (x === b && y === a),
      ),
    ),
  };
  const calls = new CallsService(
    prisma as never,
    conversations as never,
    chatEvents as never,
    {} as never,
    blocks as never,
    callMissed as never,
  );
  return { calls, store, events, prisma };
}
