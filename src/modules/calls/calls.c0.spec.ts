// Calls C0 (CEO delegate Yes D1, 2026-11-30): the security fixes from the calls study, each with its test.
//  G3 a block either way stops a ring (direct: 403; group: the blocked are skipped)
//  G4 the relayed WebRTC signal is bounded (16 KB as JSON) and call events are rate limited (invite 5/min, signal 300/min)
//  -- a ringing call nobody answers becomes `missed` after the ring timeout (timer, and lazily after a restart)
//  G13 a revoked OMS session ends the user's live calls (P2P media outlives the socket)
/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/require-await */
import { HttpException } from '@nestjs/common';
import { ChatEventsService } from '../../common/services/chat-events/chat-events.service';
import {
  chatRateLimiter,
  RATE_DEFAULTS,
} from '../../common/services/rate-limit/rate-limit';
import {
  CALL_SIGNAL_MAX_BYTES,
  jsonBytes,
} from '../../common/validators/max-json-bytes.validator';
import {
  DtoValidationError,
  validateDto,
} from '../../common/utils/validate-dto.util';
import { CallIceCandidateDto, CallSignalDto } from '../chat/chat.model';
import { callsHardeningOn } from '../../common/utils/calls-flag.util';
import {
  CALL_BLOCKED_MESSAGE,
  CallsService,
  ringTimeoutMs,
} from './calls.service';

type Conv = {
  id: number;
  hash: string;
  type: 'direct' | 'group';
  members: { user_id: string; left_at?: Date | null }[];
};

function harness(conv: Conv, blockedPairs: [string, string][] = []) {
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
    participants: store.participants.filter((p) => p.call_id === c.id),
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
  );
  return { calls, store, events, prisma };
}

const direct: Conv = {
  id: 7,
  hash: 'dm',
  type: 'direct',
  members: [{ user_id: 'a' }, { user_id: 'b' }],
};
const group: Conv = {
  id: 8,
  hash: 'grp',
  type: 'group',
  members: [
    { user_id: 'a' },
    { user_id: 'b' },
    { user_id: 'c' },
    { user_id: 'd' },
  ],
};

beforeEach(() => {
  chatRateLimiter.reset();
  process.env.CHAT_CALLS_HARDENING = 'on';
});
afterEach(() => {
  jest.useRealTimers();
  delete process.env.CHAT_CALLS_HARDENING;
});

describe('calls C0 G3: blocks stop a ring', () => {
  it('a direct call to someone who blocked the caller (or whom the caller blocked) is 403, and no call row is made', async () => {
    for (const pair of [
      ['b', 'a'],
      ['a', 'b'],
    ] as [string, string][]) {
      const h = harness(direct, [pair]);
      await expect(
        h.calls.initiateCall('a', 'dm', 'audio'),
      ).rejects.toMatchObject({
        status: 403,
        message: CALL_BLOCKED_MESSAGE,
      });
      expect(h.store.calls).toHaveLength(0);
      h.calls.onModuleDestroy();
    }
  });

  it('a group call skips the blocked members and rings the rest', async () => {
    const h = harness(group, [['c', 'a']]);
    const r = await h.calls.initiateCall('a', 'grp', 'audio');
    const invited = h.store.participants
      .filter((p) => p.status === 'invited')
      .map((p) => p.user_id);
    expect(invited.sort()).toEqual(['b', 'd']);
    const invite = h.events.find((e) => e.event === 'call:invite');
    expect(invite?.users).not.toContain('c');
    expect(r).toBeDefined();
    h.calls.onModuleDestroy();
  });

  it('a group call where every invitee is blocked is 403', async () => {
    const h = harness(group, [
      ['a', 'b'],
      ['c', 'a'],
      ['d', 'a'],
    ]);
    await expect(
      h.calls.initiateCall('a', 'grp', 'audio'),
    ).rejects.toMatchObject({ status: 403 });
    h.calls.onModuleDestroy();
  });
});

describe('calls C0 G4: signal bounds and rate limits', () => {
  const base = { call_hash: 'h', target_user_id: 'b' };

  it('an ICE/offer signal and an answer up to 32 KB pass; over 32 KB, a number or null are refused', async () => {
    const ok = { type: 'offer', sdp: 'v=0\r\n'.padEnd(24_000, 'a') };
    await expect(
      validateDto(CallIceCandidateDto, { ...base, signal: ok }),
    ).resolves.toBeDefined();
    await expect(
      validateDto(CallSignalDto, { ...base, signal: ok }),
    ).resolves.toBeDefined();
    const big = { type: 'offer', sdp: 'x'.repeat(CALL_SIGNAL_MAX_BYTES) };
    for (const signal of [big, 'y'.repeat(CALL_SIGNAL_MAX_BYTES + 1), 42, null])
      for (const Dto of [CallIceCandidateDto, CallSignalDto])
        await expect(
          validateDto(Dto, { ...base, signal }),
        ).rejects.toBeInstanceOf(DtoValidationError);
  });

  it('jsonBytes counts UTF-8 bytes (Khmer is 3 bytes a character)', () => {
    expect(jsonBytes('ក')).toBe(5); // two quotes + 3 bytes
    expect(jsonBytes({ a: 1 })).toBe(7);
    expect(jsonBytes(undefined)).toBe(-1);
    const cyc: Record<string, unknown> = {};
    cyc.self = cyc;
    expect(jsonBytes(cyc)).toBe(-1);
  });

  it(`the ${RATE_DEFAULTS.call_invite.limit + 1}th call started in a minute is 429 RATE_LIMITED`, async () => {
    const h = harness(direct);
    for (let i = 0; i < RATE_DEFAULTS.call_invite.limit; i++) {
      await h.calls.initiateCall('a', 'dm', 'audio');
      h.store.calls.forEach((c) => (c.status = 'ended')); // free the conversation for the next one
    }
    const err = await h.calls
      .initiateCall('a', 'dm', 'audio')
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpException);
    expect((err as HttpException).getStatus()).toBe(429);
    expect((err as HttpException).getResponse()).toMatchObject({
      code: 'RATE_LIMITED',
    });
    h.calls.onModuleDestroy();
  });

  it(`signalling: the ${RATE_DEFAULTS.call_signal.limit + 1}th ICE relay in a minute is 429, and the invite budget is separate`, async () => {
    const h = harness(direct);
    const call = await h.calls.initiateCall('a', 'dm', 'audio');
    for (let i = 0; i < RATE_DEFAULTS.call_signal.limit; i++)
      await h.calls.relayIceCandidate('a', call.hash!, 'b', {
        candidate: `c${i}`,
      });
    await expect(
      h.calls.relayIceCandidate('a', call.hash!, 'b', { candidate: 'x' }),
    ).rejects.toMatchObject({ status: 429 });
    // b's budget is its own
    await expect(
      h.calls.relayIceCandidate('b', call.hash!, 'a', { candidate: 'y' }),
    ).resolves.toBeUndefined();
    h.calls.onModuleDestroy();
  });
});

describe('calls C0: ring timeout', () => {
  it('ringTimeoutMs: 90 s by default (longer than the 78 s app dial timeout), env 10-300 s, anything else falls back', () => {
    expect(ringTimeoutMs({})).toBe(90_000);
    expect(ringTimeoutMs({ CHAT_CALL_RING_TIMEOUT_S: '30' })).toBe(30_000);
    for (const bad of ['5', '301', 'abc', '-1', ''])
      expect(ringTimeoutMs({ CHAT_CALL_RING_TIMEOUT_S: bad })).toBe(90_000);
  });

  it('an unanswered call becomes missed after the timeout; invitees missed, the caller left; call:end goes to everyone', async () => {
    jest.useFakeTimers();
    const h = harness(direct);
    const call = await h.calls.initiateCall('a', 'dm', 'audio');
    await jest.advanceTimersByTimeAsync(89_000);
    expect(h.store.calls[0].status).toBe('ringing');
    await jest.advanceTimersByTimeAsync(1_500);
    expect(h.store.calls[0]).toMatchObject({ status: 'missed' });
    expect(h.store.calls[0].ended_at).toBeInstanceOf(Date);
    const byUser = Object.fromEntries(
      h.store.participants.map((p) => [p.user_id, p.status]),
    );
    expect(byUser).toEqual({ a: 'left', b: 'missed' });
    const end = h.events.find((e) => e.event === 'call:end');
    expect(end?.users.sort()).toEqual(['a', 'b']);
    expect(end?.payload).toMatchObject({
      call_hash: call.hash,
      status: 'missed',
    });
  });

  it('an answered call is not touched by the timer, and answering a missed call is refused', async () => {
    jest.useFakeTimers();
    const h = harness(direct);
    const call = await h.calls.initiateCall('a', 'dm', 'audio');
    await h.calls.answer('b', call.hash!, 'a', { type: 'answer', sdp: 'v=0' });
    await jest.advanceTimersByTimeAsync(120_000);
    expect(h.store.calls[0].status).toBe('active');
    expect(h.events.filter((e) => e.event === 'call:end')).toHaveLength(0);

    const h2 = harness(direct);
    const c2 = await h2.calls.initiateCall('a', 'dm', 'audio');
    await jest.advanceTimersByTimeAsync(91_000);
    await expect(
      h2.calls.answer('b', c2.hash!, 'a', { type: 'answer', sdp: 'v=0' }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('after a restart (no timer), a stale ringing call is closed as missed when someone calls again', async () => {
    const h = harness(direct);
    h.store.calls.push({
      id: 1,
      hash: 'old',
      conversation_id: 7,
      caller_id: 'b',
      status: 'ringing',
      started_at: new Date(Date.now() - 120_000),
      ended_at: null,
    });
    h.store.participants.push(
      { id: 1, call_id: 1, user_id: 'b', status: 'joined' },
      { id: 2, call_id: 1, user_id: 'a', status: 'invited' },
    );
    const fresh = await h.calls.initiateCall('a', 'dm', 'audio');
    expect(h.store.calls[0].status).toBe('missed');
    expect(fresh.hash).not.toBe('old');
    h.calls.onModuleDestroy();
  });
});

describe('calls C0 G13: a revoked session ends the calls', () => {
  const fakeServer = (sockets: { data: Record<string, unknown> }[]) =>
    ({
      in: () => ({
        fetchSockets: async () =>
          sockets.map((s) => ({
            ...s,
            emit: jest.fn(),
            disconnect: jest.fn(),
          })),
      }),
    }) as never;

  it('endSessions runs the session-ended hooks for the user when it closed a socket, not when it closed none', async () => {
    const ev = new ChatEventsService();
    const hook = jest.fn(async () => undefined);
    ev.onSessionEnded(hook);
    ev.setServer(
      fakeServer([{ data: { user: { oauth_client_id: 3 }, sid: 's1' } }]),
    );
    expect(await ev.endSessions('u1', 3, 's1')).toBe(1);
    expect(hook).toHaveBeenCalledWith('u1');
    hook.mockClear();
    expect(await ev.endSessions('u1', 3, 'other-sid')).toBe(0);
    expect(hook).not.toHaveBeenCalled();
  });

  it('a failing hook never breaks the revoke route', async () => {
    const ev = new ChatEventsService();
    ev.onSessionEnded(async () => {
      throw new Error('db down');
    });
    ev.setServer(fakeServer([{ data: { user: { oauth_client_id: 3 } } }]));
    await expect(ev.endSessions('u1', 3)).resolves.toBe(1);
  });

  it('endStaleCallsForUser (the hook the gateway registers) ends the live call and tells the other side', async () => {
    const h = harness(direct);
    const call = await h.calls.initiateCall('a', 'dm', 'audio');
    await h.calls.answer('b', call.hash!, 'a', { type: 'answer', sdp: 'v=0' });
    (
      h.prisma as unknown as { call_participants: { findMany: jest.Mock } }
    ).call_participants.findMany = jest.fn(async () =>
      h.store.participants
        .filter((p) => p.user_id === 'b' && p.status === 'joined')
        .map((p) => ({
          ...p,
          call: h.store.calls.find((c) => c.id === p.call_id),
        })),
    );
    await h.calls.endStaleCallsForUser('b');
    expect(h.store.calls[0].status).toBe('ended');
    const end = h.events.find((e) => e.event === 'call:end');
    expect(end?.users).toContain('a');
    h.calls.onModuleDestroy();
  });
});

describe('calls C0 server flag off (CHAT_CALLS_HARDENING unset): exactly as before C0, so the installed app sees nothing new', () => {
  beforeEach(() => delete process.env.CHAT_CALLS_HARDENING);

  it('callsHardeningOn only for "on"', () => {
    expect(callsHardeningOn({})).toBe(false);
    for (const v of ['off', '1', 'true', 'yes', ''])
      expect(callsHardeningOn({ CHAT_CALLS_HARDENING: v })).toBe(false);
    expect(callsHardeningOn({ CHAT_CALLS_HARDENING: ' ON ' })).toBe(true);
  });

  it('a blocked direct call still rings, no ring timer, many invites/signals, any signal size', async () => {
    jest.useFakeTimers();
    const h = harness(direct, [['b', 'a']]);
    const call = await h.calls.initiateCall('a', 'dm', 'audio');
    expect(h.store.calls).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(600_000);
    expect(h.store.calls[0].status).toBe('ringing');
    for (let i = 0; i <= RATE_DEFAULTS.call_signal.limit; i++)
      await h.calls.relayIceCandidate('a', call.hash!, 'b', {
        candidate: `c${i}`,
      });
    for (let i = 0; i <= RATE_DEFAULTS.call_invite.limit; i++) {
      h.store.calls.forEach((c) => (c.status = 'ended'));
      await h.calls.initiateCall('a', 'dm', 'audio');
    }
    const huge = { type: 'offer', sdp: 'x'.repeat(CALL_SIGNAL_MAX_BYTES * 4) };
    await expect(
      validateDto(CallIceCandidateDto, {
        call_hash: 'h',
        target_user_id: 'b',
        signal: huge,
      }),
    ).resolves.toBeDefined();
  });
});
