import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../core/services/prisma/prisma.service';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface HealthResult {
  status: 'ok' | 'down';
  db: 'up' | 'down';
  dbLatencyMs: number | null;
  version: string;
  commit: string | null;
  uptimeSec: number;
  time: string;
}

/** The service version from package.json in the working directory (read once; 'unknown' if absent). */
export function readVersion(dir: string = process.cwd()): string {
  try {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
      version?: unknown;
    };
    return typeof pkg.version === 'string' ? pkg.version : 'unknown';
  } catch {
    return 'unknown';
  }
}
const VERSION = readVersion();

/** How long a database ping may take before the service counts the database as down. */
export const HEALTH_DB_TIMEOUT_MS = 2000;

/**
 * Liveness + readiness for deploy checks and load balancers: one `SELECT 1` on the chat database.
 * Answers only what is safe to show anyone: no host, URL, user, key or setting value.
 */
@Injectable()
export class HealthService {
  constructor(private readonly prismaService: PrismaService) {}

  async check(now: Date = new Date()): Promise<HealthResult> {
    const started = performance.now();
    let up = false;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.prismaService.$queryRaw`SELECT 1`,
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('db ping timeout')),
            HEALTH_DB_TIMEOUT_MS,
          );
        }),
      ]);
      up = true;
    } catch {
      up = false;
    } finally {
      if (timer) clearTimeout(timer);
    }
    const commit = (process.env.GIT_SHA ?? '').trim();
    return {
      status: up ? 'ok' : 'down',
      db: up ? 'up' : 'down',
      dbLatencyMs: up ? Math.round(performance.now() - started) : null,
      version: VERSION,
      commit: /^[0-9a-f]{7,40}$/.test(commit) ? commit.slice(0, 12) : null,
      uptimeSec: Math.round(process.uptime()),
      time: now.toISOString(),
    };
  }
}
