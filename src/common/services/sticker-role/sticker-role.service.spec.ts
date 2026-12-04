/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment */
import {
  STICKER_ROLE_TTL_MS,
  StickerRoleService,
  parseStickerRole,
  stickerRoleConfig,
} from './sticker-role.service';

const SECRET = 's'.repeat(40);
const CFG = {
  url: 'http://api.test/v2/internal/chat/sticker-role',
  secret: SECRET,
  timeoutMs: 1000,
};
const ok = (body: unknown, status = 200) =>
  ({
    status,
    json: () => Promise.resolve(body),
    body: null,
  }) as unknown as Response;

describe('T3 sticker role client (who manages / uses which packs, from the api)', () => {
  it('config: own URL, or the session-check sibling; a short secret or no URL = off', () => {
    expect(
      stickerRoleConfig({
        CHAT_STICKER_ROLE_URL: 'https://a/x',
        CHAT_SESSION_CHECK_SECRET: SECRET,
      })?.url,
    ).toBe('https://a/x');
    expect(
      stickerRoleConfig({
        CHAT_SESSION_CHECK_URL:
          'http://api:3000/api/v2/internal/chat/session-check',
        CHAT_SESSION_CHECK_SECRET: SECRET,
      })?.url,
    ).toBe('http://api:3000/api/v2/internal/chat/sticker-role');
    expect(
      stickerRoleConfig({
        CHAT_STICKER_ROLE_URL: 'https://a/x',
        CHAT_SESSION_CHECK_SECRET: 'short',
      }),
    ).toBeNull();
    expect(
      stickerRoleConfig({
        CHAT_STICKER_ROLE_URL: 'file:///etc/x',
        CHAT_SESSION_CHECK_SECRET: SECRET,
      }),
    ).toBeNull();
    expect(stickerRoleConfig({ CHAT_SESSION_CHECK_SECRET: SECRET })).toBeNull();
  });

  it('parse: only the exact shape; an org admin needs an org; odd org ids refused', () => {
    expect(
      parseStickerRole({
        org_id: 'org-1',
        platform_admin: false,
        org_admin: true,
      }),
    ).toEqual({
      org_id: 'org-1',
      platform_admin: false,
      org_admin: true,
    });
    expect(
      parseStickerRole({ org_id: null, platform_admin: true, org_admin: true }),
    ).toEqual({
      org_id: null,
      platform_admin: true,
      org_admin: false,
    });
    for (const bad of [
      null,
      'x',
      { org_id: 'a/b', platform_admin: false, org_admin: false },
      { org_id: 1, platform_admin: false, org_admin: false },
      { org_id: null, platform_admin: 'true', org_admin: false },
      { org_id: null, platform_admin: false },
      { org_id: 'x'.repeat(65), platform_admin: false, org_admin: false },
    ])
      expect(parseStickerRole(bad)).toBeNull();
  });

  it('get: sends the secret and user, keeps the answer 60 s, shares one call in flight', async () => {
    const svc = new StickerRoleService();
    svc.config = CFG;
    let t = 1_000;
    svc.now = () => t;
    const fetchImpl = jest
      .fn()
      .mockResolvedValue(
        ok({ org_id: 'o1', platform_admin: false, org_admin: false }),
      );
    svc.fetchImpl = fetchImpl;
    const [a, b] = await Promise.all([svc.get('u1'), svc.get('u1')]);
    expect(a).toEqual({
      org_id: 'o1',
      platform_admin: false,
      org_admin: false,
    });
    expect(b).toEqual(a);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(CFG.url);
    expect(init.headers.authorization).toBe(`Bearer ${SECRET}`);
    expect(JSON.parse(init.body)).toEqual({ user_id: 'u1' });
    expect(init.redirect).toBe('error');
    t += STICKER_ROLE_TTL_MS - 1;
    await svc.get('u1');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    t += 2;
    await svc.get('u1');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('fails closed and keeps nothing: unreachable, non-200, bad body, not configured', async () => {
    const svc = new StickerRoleService();
    svc.config = CFG;
    svc.fetchImpl = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));
    expect(await svc.get('u')).toBeNull();
    svc.fetchImpl = jest.fn().mockResolvedValue(ok({}, 401));
    expect(await svc.get('u')).toBeNull();
    svc.fetchImpl = jest
      .fn()
      .mockResolvedValue(
        ok({ org_id: 'o', platform_admin: 1, org_admin: false }),
      );
    expect(await svc.get('u')).toBeNull();
    const good = jest
      .fn()
      .mockResolvedValue(
        ok({ org_id: null, platform_admin: true, org_admin: false }),
      );
    svc.fetchImpl = good;
    expect(await svc.get('u')).toMatchObject({ platform_admin: true });
    expect(good).toHaveBeenCalledTimes(1);
    const off = new StickerRoleService();
    off.config = null;
    off.fetchImpl = jest.fn();
    expect(await off.get('u')).toBeNull();
    expect(off.fetchImpl).not.toHaveBeenCalled();
  });
});
