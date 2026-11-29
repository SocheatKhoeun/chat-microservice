import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  HEALTH_DB_TIMEOUT_MS,
  HealthService,
  readVersion,
} from './health.service';
import { HealthController } from './health.controller';
import { PrismaService } from '../../core/services/prisma/prisma.service';

const make = (queryRaw: jest.Mock) =>
  new HealthService({ $queryRaw: queryRaw } as unknown as PrismaService);

describe('HealthService', () => {
  const now = new Date('2026-11-29T16:00:00.000Z');
  afterEach(() => {
    delete process.env.GIT_SHA;
    jest.useRealTimers();
  });

  it('is ok with db up, a latency, the version and the commit', async () => {
    process.env.GIT_SHA = '582fba2aabbccddeeff00112233445566778899aa';
    const r = await make(jest.fn().mockResolvedValue([{ 1: 1 }])).check(now);
    expect(r).toMatchObject({
      status: 'ok',
      db: 'up',
      commit: '582fba2aabbc',
      time: now.toISOString(),
    });
    expect(r.dbLatencyMs).toBeGreaterThanOrEqual(0);
    expect(typeof r.version).toBe('string');
  });

  it('is down when the database query fails, and says nothing about why', async () => {
    const r = await make(
      jest
        .fn()
        .mockRejectedValue(
          new Error('connect ECONNREFUSED 127.0.0.1:3308 user=chat'),
        ),
    ).check(now);
    expect(r).toMatchObject({ status: 'down', db: 'down', dbLatencyMs: null });
    expect(JSON.stringify(r)).not.toMatch(
      /ECONNREFUSED|3308|user=|password|mysql:\/\//,
    );
  });

  it('is down when the database does not answer within the timeout', async () => {
    jest.useFakeTimers();
    const p = make(
      jest.fn().mockReturnValue(new Promise(() => undefined)),
    ).check(now);
    jest.advanceTimersByTime(HEALTH_DB_TIMEOUT_MS + 1);
    await expect(p).resolves.toMatchObject({ status: 'down', db: 'down' });
  });

  it('shows only a hex commit; anything else is null', async () => {
    process.env.GIT_SHA = 'main; rm -rf /';
    const r = await make(jest.fn().mockResolvedValue([])).check(now);
    expect(r.commit).toBeNull();
  });

  it('answers only the fixed keys', async () => {
    const r = await make(jest.fn().mockResolvedValue([])).check(now);
    expect(Object.keys(r).sort()).toEqual([
      'commit',
      'db',
      'dbLatencyMs',
      'status',
      'time',
      'uptimeSec',
      'version',
    ]);
  });

  it('reads the version from package.json, or "unknown"', () => {
    const dir = mkdtempSync(join(tmpdir(), 'health-'));
    expect(readVersion(dir)).toBe('unknown');
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ version: '9.9.9' }),
    );
    expect(readVersion(dir)).toBe('9.9.9');
  });
});

describe('HealthController', () => {
  const res = () => ({ status: jest.fn(), setHeader: jest.fn() });

  it('answers 200 when ok, 503 when down, never cached', async () => {
    for (const [status, code] of [
      ['ok', 200],
      ['down', 503],
    ] as const) {
      const r = res();
      const c = new HealthController({
        check: jest.fn().mockResolvedValue({ status }),
      } as unknown as HealthService);
      await c.health(r as never);
      expect(r.status).toHaveBeenCalledWith(code);
      expect(r.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
    }
  });
});
