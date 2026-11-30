import { Logger } from '@nestjs/common';
import {
  SessionCheckService,
  sessionCheckConfig,
  sessionCheckSkipped,
} from './session-check.service';

const SECRET = 's'.repeat(40);
const URL_ = 'http://127.0.0.1:3211/api/v2/internal/chat/session-check';
const SID = 'abcdefghijklmnopqrstuvwxyz012345';

describe('sessionCheckConfig / sessionCheckSkipped', () => {
  it('needs an http(s) url and a secret of 32+ characters', () => {
    expect(sessionCheckConfig({})).toBeNull();
    expect(
      sessionCheckConfig({
        CHAT_SESSION_CHECK_URL: URL_,
        CHAT_SESSION_CHECK_SECRET: 'short',
      }),
    ).toBeNull();
    expect(
      sessionCheckConfig({
        CHAT_SESSION_CHECK_URL: 'file:///etc/passwd',
        CHAT_SESSION_CHECK_SECRET: SECRET,
      }),
    ).toBeNull();
    expect(
      sessionCheckConfig({
        CHAT_SESSION_CHECK_URL: URL_,
        CHAT_SESSION_CHECK_SECRET: SECRET,
      }),
    ).toEqual({ url: URL_, secret: SECRET, timeoutMs: 3000 });
  });
  it('skip only with CHAT_SESSION_CHECK=off, never in production', () => {
    expect(sessionCheckSkipped({})).toBe(false);
    expect(sessionCheckSkipped({ CHAT_SESSION_CHECK: 'off' })).toBe(true);
    expect(
      sessionCheckSkipped({
        CHAT_SESSION_CHECK: 'off',
        NODE_ENV: 'production',
      }),
    ).toBe(false);
  });
});

describe('SessionCheckService.check', () => {
  beforeAll(() =>
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined),
  );
  afterAll(() => jest.restoreAllMocks());

  const make = (reply: (() => Promise<Response>) | null) => {
    const s = new SessionCheckService();
    s.config = reply ? { url: URL_, secret: SECRET, timeoutMs: 500 } : null;
    s.skipped = false;
    const f = jest.fn<Promise<Response>, Parameters<typeof fetch>>(
      reply ?? (() => Promise.reject(new Error('not called'))),
    );
    s.fetchImpl = f;
    return { s, f };
  };
  const json = (status: number, body: unknown) => () =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      }),
    );

  it('active session: one POST with the bearer secret and {user_id, sid}', async () => {
    const { s, f } = make(json(200, { active: true }));
    expect(await s.check('u1', SID)).toBe('active');
    const [url, init] = f.mock.calls[0];
    expect(url).toBe(URL_);
    expect(init?.method).toBe('POST');
    expect((init?.headers as Record<string, string>).authorization).toBe(
      `Bearer ${SECRET}`,
    );
    expect(JSON.parse(init?.body as string)).toEqual({
      user_id: 'u1',
      sid: SID,
    });
    expect(init?.redirect).toBe('error');
  });

  it('revoked session or disabled officer: revoked', async () => {
    expect(await make(json(200, { active: false })).s.check('u1', SID)).toBe(
      'revoked',
    );
  });

  it('a token without sid is refused without asking', async () => {
    const { s, f } = make(json(200, { active: true }));
    expect(await s.check('u1', undefined)).toBe('no_sid');
    expect(f).not.toHaveBeenCalled();
  });

  it.each([
    ['a 401', json(401, { active: true })],
    ['a 500', json(500, {})],
    ['a body without active', json(200, { ok: true })],
    ['active as a string', json(200, { active: 'true' })],
    [
      'not json',
      () => Promise.resolve(new Response('<html>', { status: 200 })),
    ],
    ['a network error', () => Promise.reject(new TypeError('fetch failed'))],
  ])('%s: unavailable (fail closed)', async (_n, reply) => {
    expect(await make(reply).s.check('u1', SID)).toBe('unavailable');
  });

  it('a silent api times out: unavailable', async () => {
    const { s } = make(() => Promise.resolve(new Response('{}')));
    s.fetchImpl = (_u: Parameters<typeof fetch>[0], init?: RequestInit) =>
      new Promise<Response>((_res, rej) => {
        const signal: AbortSignal | null | undefined = init?.signal;
        signal?.addEventListener('abort', () => rej(new Error('aborted')));
      });
    expect(await s.check('u1', SID)).toBe('unavailable');
  });

  it('not configured: refused, unless skipped (dev)', async () => {
    const { s, f } = make(null);
    expect(await s.check('u1', SID)).toBe('not_configured');
    s.skipped = true;
    expect(await s.check('u1', undefined)).toBe('active');
    expect(f).not.toHaveBeenCalled();
  });
});
