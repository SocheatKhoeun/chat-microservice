// Calls C1 (CEO T8 Yes, calls D1-D5 Yes): what the web's 1:1 voice calls add on the server, all behind CHAT_CALLS=on.
//  - call payloads carry the conversation hash (an optional field); off = the payload the installed app knows
//  - a call nobody answered (ring timeout, or the caller hung up first) sends one missed-call notice per invitee who
//    never answered to the api (the bell); a declined or answered call sends none; off = no notice
//  - the trusted client's audit read: metadata only, the client's own users, a bounded window; off = 404
/* eslint-disable @typescript-eslint/require-await */
import type { CallMissed } from '../../common/services/call-missed/call-missed.service';
import { chatRateLimiter } from '../../common/services/rate-limit/rate-limit';
import { callsC1On } from '../../common/utils/calls-flag.util';
import { AuditCallDto, CallResponseDto } from './calls.model';
import { Conv, harness } from './calls.harness';
import { CallsService } from './calls.service';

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
  members: [{ user_id: 'a' }, { user_id: 'b' }, { user_id: 'c' }],
};

// typed like CallMissedService.send, so mock.calls[i][0] is a CallMissed (tsc)
const missedMock = () => ({
  send: jest.fn<Promise<'sent'>, [CallMissed]>(async () => 'sent'),
});
const flush = () => new Promise((r) => setImmediate(r));

beforeEach(() => {
  chatRateLimiter.reset();
  process.env.CHAT_CALLS = 'on';
  process.env.CHAT_CALLS_HARDENING = 'on';
});
afterEach(() => {
  jest.useRealTimers();
  delete process.env.CHAT_CALLS;
  delete process.env.CHAT_CALLS_HARDENING;
});

describe('calls C1 flag', () => {
  it('callsC1On only for "on"', () => {
    expect(callsC1On({})).toBe(false);
    for (const v of ['', 'off', '1', 'true', 'yes'])
      expect(callsC1On({ CHAT_CALLS: v })).toBe(false);
    expect(callsC1On({ CHAT_CALLS: ' ON ' })).toBe(true);
  });
});

describe('calls C1: the conversation hash on call payloads', () => {
  it('on: call:invite (to the callee) and the ack carry conversation_hash', async () => {
    const h = harness(direct, [], missedMock());
    const r = await h.calls.initiateCall('a', 'dm', 'audio');
    expect(r.conversation_hash).toBe('dm');
    const inv = h.events.find((e) => e.event === 'call:invite');
    expect((inv?.payload as CallResponseDto).conversation_hash).toBe('dm');
    h.calls.onModuleDestroy();
  });

  it('off: the payload on the wire (JSON) has exactly the keys it had before C1 (installed app 1.3.1)', async () => {
    delete process.env.CHAT_CALLS;
    const h = harness(direct, [], missedMock());
    const r = await h.calls.initiateCall('a', 'dm', 'audio');
    const inv = h.events.find((e) => e.event === 'call:invite');
    expect(JSON.stringify(inv?.payload)).toBe(JSON.stringify(r));
    const wireOff = JSON.parse(JSON.stringify(r)) as Record<string, unknown>;
    expect(wireOff).not.toHaveProperty('conversation_hash');
    // the same call with the flag on differs by that one key only
    process.env.CHAT_CALLS = 'on';
    const wireOn = JSON.parse(
      JSON.stringify(
        new CallResponseDto({
          ...(h.store.calls[0] as object),
          participants: [],
        } as never),
      ),
    ) as Record<string, unknown>;
    expect(Object.keys(wireOn).filter((k) => !(k in wireOff))).toEqual([]);
    const withConv = JSON.parse(
      JSON.stringify(
        new CallResponseDto({
          ...(h.store.calls[0] as object),
          participants: [],
          conversation: { hash: 'dm' },
        } as never),
      ),
    ) as Record<string, unknown>;
    expect(Object.keys(withConv).filter((k) => !(k in wireOff))).toEqual([
      'conversation_hash',
    ]);
    h.calls.onModuleDestroy();
  });
});

describe('calls C1: missed-call notices', () => {
  it('the ring timeout: one notice for the callee (never the caller), with the conversation and type', async () => {
    jest.useFakeTimers();
    const m = missedMock();
    const h = harness(direct, [], m);
    const r = await h.calls.initiateCall('a', 'dm', 'audio');
    await jest.advanceTimersByTimeAsync(91_000);
    jest.useRealTimers();
    await flush();
    expect(m.send).toHaveBeenCalledTimes(1);
    expect(m.send.mock.calls[0]).toEqual([
      expect.objectContaining({
        call_hash: r.hash,
        conversation_hash: 'dm',
        conversation_type: 'direct',
        caller_id: 'a',
        user_ids: ['b'],
        type: 'audio',
      }),
    ]);
    expect(Object.keys(m.send.mock.calls[0][0] as object).sort()).toEqual([
      'at',
      'call_hash',
      'caller_id',
      'conversation_hash',
      'conversation_type',
      'type',
      'user_ids',
    ]);
    h.calls.onModuleDestroy();
  });

  it('the caller hangs up before an answer (cancelled): the callee missed it', async () => {
    const m = missedMock();
    const h = harness(direct, [], m);
    const r = await h.calls.initiateCall('a', 'dm', 'audio');
    await h.calls.ring('b', r.hash!);
    await h.calls.endCall('a', r.hash!);
    await flush();
    expect(h.store.calls[0].status).toBe('cancelled');
    expect(m.send).toHaveBeenCalledTimes(1);
    expect(m.send.mock.calls[0][0].user_ids).toEqual(['b']);
    h.calls.onModuleDestroy();
  });

  it('a declined call and an answered call send no notice', async () => {
    const m = missedMock();
    const h = harness(direct, [], m);
    const r1 = await h.calls.initiateCall('a', 'dm', 'audio');
    await h.calls.reject('b', r1.hash!);
    const r2 = await h.calls.initiateCall('a', 'dm', 'audio');
    await h.calls.answer('b', r2.hash!, 'a', { type: 'answer', sdp: 'x' });
    await h.calls.endCall('b', r2.hash!);
    await flush();
    expect(m.send).not.toHaveBeenCalled();
    h.calls.onModuleDestroy();
  });

  it('a group call: only the members who never answered, once', async () => {
    const m = missedMock();
    const h = harness(group, [], m);
    const r = await h.calls.initiateCall('a', 'grp', 'audio');
    await h.calls.answer('b', r.hash!, 'a', { type: 'answer', sdp: 'x' });
    await h.calls.endCall('a', r.hash!);
    await h.calls.endCall('b', r.hash!); // already over: no second notice
    await flush();
    expect(m.send).toHaveBeenCalledTimes(1);
    expect(m.send.mock.calls[0][0]).toMatchObject({
      conversation_type: 'group',
      user_ids: ['c'],
    });
    h.calls.onModuleDestroy();
  });

  it('flag off: no notice (as before C1)', async () => {
    delete process.env.CHAT_CALLS;
    const m = missedMock();
    const h = harness(direct, [], m);
    const r = await h.calls.initiateCall('a', 'dm', 'audio');
    await h.calls.endCall('a', r.hash!);
    await flush();
    expect(m.send).not.toHaveBeenCalled();
    h.calls.onModuleDestroy();
  });

  it('a failing notice never fails the call path', async () => {
    const m = {
      send: jest.fn(async () => {
        throw new Error('down');
      }),
    };
    const h = harness(direct, [], m);
    const r = await h.calls.initiateCall('a', 'dm', 'audio');
    await expect(h.calls.endCall('a', r.hash!)).resolves.toBeDefined();
    await flush();
    h.calls.onModuleDestroy();
  });
});

describe('calls C1: the trusted client audit read', () => {
  const at = (s: string) => new Date(s);
  const row = {
    id: 9,
    hash: 'c9',
    conversation_id: 7,
    caller_id: 'a',
    type: 'audio',
    status: 'ended',
    started_at: at('2026-12-01T01:00:00Z'),
    answered_at: at('2026-12-01T01:00:05Z'),
    ended_at: at('2026-12-01T01:04:17Z'),
    participants: [
      {
        user_id: 'a',
        status: 'left',
        joined_at: at('2026-12-01T01:00:00Z'),
        left_at: at('2026-12-01T01:04:17Z'),
      },
    ],
    conversation: { hash: 'dm', type: 'direct' },
  };
  const make = (rows: unknown[] = [row]) => {
    const prisma = { calls: { findMany: jest.fn(async () => rows) } };
    const svc = new CallsService(
      prisma as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    return { svc, prisma };
  };

  it("scopes to the client's users and the window, newest first; metadata only with the talk time", async () => {
    const { svc, prisma } = make();
    const r = await svc.listForAudit(3, {
      from: '2026-12-01T00:00:00Z',
      to: '2026-12-02T00:00:00Z',
      user_id: 'b',
      cursor: 50,
      limit: 1,
    });
    const arg = prisma.calls.findMany.mock.calls[0] as unknown as [
      Record<string, any>,
    ];
    expect(arg[0].where).toEqual({
      caller: { oauth_client_id: 3 },
      started_at: {
        gte: at('2026-12-01T00:00:00Z'),
        lt: at('2026-12-02T00:00:00Z'),
      },
      id: { lt: 50 },
      participants: { some: { user_id: 'b' } },
    });
    expect(arg[0].orderBy).toEqual({ id: 'desc' });
    expect(arg[0].take).toBe(1);
    expect(r.next_cursor).toBe(9);
    expect(r.data[0]).toBeInstanceOf(AuditCallDto);
    expect(r.data[0].duration_s).toBe(252);
    expect(r.data[0].conversation_type).toBe('direct');
    expect(Object.keys(r.data[0]).sort()).toEqual(
      [
        'answered_at',
        'caller_id',
        'conversation_type',
        'duration_s',
        'ended_at',
        'hash',
        'id',
        'participants',
        'started_at',
        'status',
        'type',
      ].sort(),
    );
  });

  it('defaults to the last 30 days; a reversed or a >366-day window is 400', async () => {
    const { svc, prisma } = make([]);
    const r = await svc.listForAudit(3, {});
    expect(r).toEqual({ data: [], next_cursor: null });
    const w = (
      prisma.calls.findMany.mock.calls[0] as unknown as [
        { where: { started_at: { gte: Date; lt: Date } } },
      ]
    )[0].where.started_at;
    expect(w.lt.getTime() - w.gte.getTime()).toBe(30 * 86_400_000);
    await expect(
      svc.listForAudit(3, {
        from: '2026-12-02T00:00:00Z',
        to: '2026-12-01T00:00:00Z',
      }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      svc.listForAudit(3, {
        from: '2025-01-01T00:00:00Z',
        to: '2026-12-01T00:00:00Z',
      }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('flag off: 404, nothing read', async () => {
    delete process.env.CHAT_CALLS;
    const { svc, prisma } = make();
    await expect(svc.listForAudit(3, {})).rejects.toMatchObject({
      status: 404,
    });
    expect(prisma.calls.findMany).not.toHaveBeenCalled();
  });
});
