/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/require-await */
import { CallMissedService, callMissedConfig } from './call-missed.service';

const SECRET = 's'.repeat(40);
const missed = {
  call_hash: 'c1',
  conversation_hash: 'h1',
  conversation_type: 'direct' as const,
  caller_id: 'a',
  user_ids: ['b'],
  type: 'audio' as const,
  at: '2026-12-05T01:00:00.000Z',
};

describe('calls C1 call-missed config', () => {
  it('uses CHAT_CALL_MISSED_URL, else the mention-push URL with its last segment swapped; needs the 32+ char secret', () => {
    expect(callMissedConfig({})).toBeNull();
    expect(
      callMissedConfig({
        CHAT_CALL_MISSED_URL: 'http://127.0.0.1:3000/x',
        CHAT_SESSION_CHECK_SECRET: 'short',
      }),
    ).toBeNull();
    expect(
      callMissedConfig({
        CHAT_CALL_MISSED_URL: 'ftp://x/y',
        CHAT_SESSION_CHECK_SECRET: SECRET,
      }),
    ).toBeNull();
    expect(
      callMissedConfig({
        CHAT_MENTION_PUSH_URL:
          'http://127.0.0.1:3000/v2/internal/chat/mention-push',
        CHAT_SESSION_CHECK_SECRET: SECRET,
      })?.url,
    ).toBe('http://127.0.0.1:3000/v2/internal/chat/call-missed');
    // a mention URL of another shape is not guessed from
    expect(
      callMissedConfig({
        CHAT_MENTION_PUSH_URL: 'http://127.0.0.1:3000/push',
        CHAT_SESSION_CHECK_SECRET: SECRET,
      }),
    ).toBeNull();
    expect(
      callMissedConfig({
        CHAT_CALL_MISSED_URL: ' https://api/v2/internal/chat/call-missed ',
        CHAT_MENTION_PUSH_URL: 'http://other/mention-push',
        CHAT_SESSION_CHECK_SECRET: SECRET,
        CHAT_MENTION_PUSH_TIMEOUT_MS: '99999',
      }),
    ).toEqual({
      url: 'https://api/v2/internal/chat/call-missed',
      secret: SECRET,
      timeoutMs: 3000,
    });
  });
});

describe('calls C1 CallMissedService.send', () => {
  const make = (impl: any) => {
    const s = new CallMissedService();
    s.config = {
      url: 'http://127.0.0.1:3000/v2/internal/chat/call-missed',
      secret: SECRET,
      timeoutMs: 500,
    };
    s.fetchImpl = jest.fn(impl);
    (s as any).logger = { warn: jest.fn() };
    return s;
  };

  it('posts ids, type and time only with the bearer secret, no redirects', async () => {
    const s = make(async () => ({ ok: true, status: 200 }));
    expect(await s.send(missed)).toBe('sent');
    const [url, init] = (s.fetchImpl as jest.Mock).mock.calls[0];
    expect(url).toBe('http://127.0.0.1:3000/v2/internal/chat/call-missed');
    expect(init.method).toBe('POST');
    expect(init.headers.authorization).toBe(`Bearer ${SECRET}`);
    expect(init.redirect).toBe('error');
    expect(JSON.parse(init.body)).toEqual(missed);
  });

  it('skips with no config or nobody missed', async () => {
    const s = make(async () => ({ ok: true }));
    expect(await s.send({ ...missed, user_ids: [] })).toBe('skipped');
    s.config = null;
    expect(await s.send(missed)).toBe('skipped');
    expect(s.fetchImpl).not.toHaveBeenCalled();
  });

  it('a refusal or a network error is "failed", logged by count, never the secret, never thrown', async () => {
    const refused = make(async () => ({ ok: false, status: 403 }));
    expect(await refused.send(missed)).toBe('failed');
    const down = make(async () => {
      throw Object.assign(new Error(`boom ${SECRET}`), { name: 'TypeError' });
    });
    expect(await down.send(missed)).toBe('failed');
    const logs = [refused, down]
      .flatMap((s) => (s as any).logger.warn.mock.calls.flat())
      .join('\n');
    expect(logs).toContain('(1 users)');
    expect(logs).not.toContain(SECRET);
  });
});
