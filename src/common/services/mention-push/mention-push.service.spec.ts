import { MentionPushService, mentionPushConfig } from './mention-push.service';

const SECRET = 's'.repeat(40);
const push = {
  sender_id: 'a',
  user_ids: ['b', 'c'],
  conversation_hash: 'h1',
  conversation_name: 'Team',
};

describe('Pb1 mention push config', () => {
  it('needs an http(s) url and the 32+ char session-check secret; the timeout is bounded', () => {
    expect(mentionPushConfig({})).toBeNull();
    expect(
      mentionPushConfig({
        CHAT_MENTION_PUSH_URL: 'ftp://x',
        CHAT_SESSION_CHECK_SECRET: SECRET,
      }),
    ).toBeNull();
    expect(
      mentionPushConfig({
        CHAT_MENTION_PUSH_URL: 'http://127.0.0.1:3000/p',
        CHAT_SESSION_CHECK_SECRET: 'short',
      }),
    ).toBeNull();
    expect(
      mentionPushConfig({
        CHAT_MENTION_PUSH_URL: ' http://127.0.0.1:3000/p ',
        CHAT_SESSION_CHECK_SECRET: SECRET,
      }),
    ).toEqual({
      url: 'http://127.0.0.1:3000/p',
      secret: SECRET,
      timeoutMs: 3000,
    });
    for (const t of ['50', '99999', 'x'])
      expect(
        mentionPushConfig({
          CHAT_MENTION_PUSH_URL: 'https://a/p',
          CHAT_SESSION_CHECK_SECRET: SECRET,
          CHAT_MENTION_PUSH_TIMEOUT_MS: t,
        })?.timeoutMs,
      ).toBe(3000);
    expect(
      mentionPushConfig({
        CHAT_MENTION_PUSH_URL: 'https://a/p',
        CHAT_SESSION_CHECK_SECRET: SECRET,
        CHAT_MENTION_PUSH_TIMEOUT_MS: '500',
      })?.timeoutMs,
    ).toBe(500);
  });
});

describe('Pb1 MentionPushService.send', () => {
  const make = (impl: any) => {
    const s = new MentionPushService();
    s.config = {
      url: 'http://127.0.0.1:3000/v2/internal/chat/mention-push',
      secret: SECRET,
      timeoutMs: 500,
    };
    s.fetchImpl = jest.fn(impl);
    (s as any).logger = { warn: jest.fn() };
    return s;
  };

  it('posts ids only (no message text) with the bearer secret, no redirects', async () => {
    const s = make(async () => ({ ok: true, status: 200 }));
    expect(await s.send(push)).toBe('sent');
    const [url, init] = (s.fetchImpl as jest.Mock).mock.calls[0];
    expect(url).toBe('http://127.0.0.1:3000/v2/internal/chat/mention-push');
    expect(init.method).toBe('POST');
    expect(init.headers.authorization).toBe(`Bearer ${SECRET}`);
    expect(init.redirect).toBe('error');
    expect(JSON.parse(init.body)).toEqual(push);
  });

  it('skips with no config or nobody to push', async () => {
    const s = make(async () => ({ ok: true }));
    expect(await s.send({ ...push, user_ids: [] })).toBe('skipped');
    s.config = null;
    expect(await s.send(push)).toBe('skipped');
    expect(s.fetchImpl).not.toHaveBeenCalled();
  });

  it('a refusal or a network error is "failed", logged by count, never the secret, never thrown', async () => {
    const refused = make(async () => ({ ok: false, status: 403 }));
    expect(await refused.send(push)).toBe('failed');
    const down = make(async () => {
      throw Object.assign(new Error(`boom ${SECRET}`), { name: 'TypeError' });
    });
    expect(await down.send(push)).toBe('failed');
    const logs = [refused, down]
      .flatMap((s) => (s as any).logger.warn.mock.calls.flat())
      .join('\n');
    expect(logs).toContain('(2 users)');
    expect(logs).not.toContain(SECRET);
  });
});
