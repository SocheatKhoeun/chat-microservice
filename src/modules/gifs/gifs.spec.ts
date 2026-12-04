/**
 * messages-telegram P3, T2 GIF proxy. The PM's checks (2026-12-05): the proxy never forwards a user id, an IP or an
 * auth header to the provider, and the key never shows in an answer or a log line. Plus: flag off = 404 and no
 * provider call, strictest rating, cache, rate limits, chat media URLs only, the media route's ticket, type and size
 * checks, the trusted-client settings route.
 */
/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument, @typescript-eslint/require-await */
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { chatRateLimiter } from '../../common/services/rate-limit/rate-limit';
import {
  signFileTicket,
  fileTicketKey,
} from '../../common/utils/file-ticket.util';
import { GifSettingsController } from './gif-settings.controller';
import {
  GifFetch,
  GifService,
  gifTicketKey,
  cleanGifQuery,
  GIF_SETTING_KEY,
  GIF_SETTING_PROVIDER,
} from './gif.service';
import { GifsController } from './gifs.controller';
import { giphy } from './gif.provider';
import { randomBytes } from 'node:crypto';
import { openGifKey, sealGifKey } from './gif-key-seal';
import {
  type MessageKeyring,
  wrapMessageKey,
} from '../../common/utils/message-keyring';

/** a test keyring (the KEK in chat is a 0600 file, never in the DB) */
const testKeyring = (id = 'k1test'): MessageKeyring => ({
  activeId: id,
  keys: new Map([[id, randomBytes(32)]]),
});
const KR = testKeyring();

const USER = 'u-officer-42';
/** fake keys made at run time, so no key-shaped literal is committed */
const fakeKey = (tag: string) => tag + randomBytes(12).toString('hex');
const KEY = fakeKey('testkey');
const SECRET = 'service-secret-for-tests';
const IP = '203.0.113.77';
const BEARER = 'Bearer eyJ.user.token';

jest.mock('../../common/guards/oauth-jwt/oauth-jwt.guard', () => ({
  OauthJwtGuard: class {
    canActivate(c: any) {
      c.switchToHttp().getRequest().user = { id: 'u-officer-42' };
      return true;
    }
  },
}));
jest.mock('../../common/guards/oauth/oauth.guard', () => ({
  OauthGuard: class {
    canActivate() {
      return true;
    }
  },
}));

type Call = { url: string; init: Parameters<GifFetch>[1] };

const giphyBody = (n: number, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    data: Array.from({ length: n }, (_, i) => ({
      id: `abcDEF${i}xyz`,
      title: `cat ${i}`,
      rating: 'g',
      url: `https://giphy.com/gifs/abcDEF${i}xyz?api_key=${KEY}`,
      images: {
        fixed_height: {
          url: `https://media2.giphy.com/media/v1.x/abcDEF${i}xyz/200.gif?cid=1&api_key=${KEY}`,
          width: '356',
          height: '200',
        },
        fixed_width_small: { url: `https://evil.example/abcDEF${i}xyz.gif` },
      },
    })),
    pagination: { offset: 0, count: n, total_count: 100 },
    meta: { msg: `OK ${KEY}` },
    ...extra,
  });

type Answer = {
  status: number;
  body?: string | Buffer;
  headers?: Record<string, string | undefined>;
};

function makeFetch(answer: (url: string) => Answer) {
  const calls: Call[] = [];
  const f: GifFetch = async (url, init) => {
    calls.push({ url, init });
    const a = answer(url);
    const h = new Map(
      Object.entries(a.headers ?? {})
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => [k.toLowerCase(), v as string]),
    );
    const buf = Buffer.isBuffer(a.body) ? a.body : Buffer.from(a.body ?? '');
    return {
      status: a.status,
      headers: { get: (n: string) => h.get(n.toLowerCase()) ?? null },
      text: async () => buf.toString('utf8'),
      arrayBuffer: async () =>
        buf.buffer.slice(
          buf.byteOffset,
          buf.byteOffset + buf.length,
        ) as ArrayBuffer,
    };
  };
  return { f, calls };
}

function setup(
  opts: {
    env?: Record<string, string>;
    settings?: Record<string, string>;
    fetch?: ReturnType<typeof makeFetch>;
    /** null = chat runs with no keyring; default KR */
    keyring?: MessageKeyring | null;
    /** store settings as given (a key is sealed with KR otherwise, as putSettings stores it) */
    raw?: boolean;
  } = {},
) {
  const given = opts.settings ?? {
    [GIF_SETTING_PROVIDER]: 'giphy',
    [GIF_SETTING_KEY]: KEY,
  };
  const rows: Record<string, string> = { ...given };
  if (!opts.raw && given[GIF_SETTING_KEY] !== undefined)
    rows[GIF_SETTING_KEY] = sealGifKey(given[GIF_SETTING_KEY], KR);
  const keyring = opts.keyring === undefined ? KR : opts.keyring;
  const prisma: any = {
    settings: {
      findMany: jest.fn(async ({ where }: any) =>
        Object.entries(rows)
          .filter(([k]) => where.key.in.includes(k))
          .map(([key, value]) => ({ key, value })),
      ),
      upsert: jest.fn(async ({ where, update, create }: any) => {
        rows[where.key] =
          rows[where.key] !== undefined ? update.value : create.value;
      }),
      deleteMany: jest.fn(async ({ where }: any) => {
        delete rows[where.key];
      }),
    },
  };
  const settingService: any = { getSecret: jest.fn(async () => SECRET) };
  const fetch =
    opts.fetch ??
    makeFetch(() => ({
      status: 200,
      body: giphyBody(3),
      headers: { 'content-type': 'application/json' },
    }));
  const logs: string[] = [];
  let t = 1_800_000_000_000;
  const clock = { now: () => t, add: (ms: number) => (t += ms) };
  const env = {
    CHAT_GIF_PROXY: 'on',
    CHAT_PUBLIC_URL: 'https://chat.example.gov.kh',
    ...(opts.env ?? {}),
  };
  const svc = new GifService(
    prisma,
    settingService,
    fetch.f,
    clock.now,
    (l) => logs.push(l),
    env,
    () => keyring,
  );
  return { svc, prisma, rows, fetch, logs, clock };
}

beforeEach(() => chatRateLimiter.reset());

describe('GIF proxy: privacy (PM checks)', () => {
  let app: INestApplication;
  let s: ReturnType<typeof setup>;

  beforeAll(async () => {
    s = setup({
      fetch: makeFetch((url) =>
        url.startsWith('https://api.giphy.com/')
          ? {
              status: 200,
              body: giphyBody(3),
              headers: { 'content-type': 'application/json' },
            }
          : {
              status: 200,
              body: Buffer.from('GIF89a....'),
              headers: {
                'content-type': 'image/gif',
                'set-cookie': 'tracker=1',
              },
            },
      ),
    });
    const mod = await Test.createTestingModule({
      controllers: [GifsController, GifSettingsController],
      providers: [{ provide: GifService, useValue: s.svc }],
    }).compile();
    app = mod.createNestApplication();
    app.setGlobalPrefix('api');
    await app.init();
  });
  afterAll(() => app?.close());

  it('sends only the search words, key, limit, offset and rating=g: no user id, IP or auth header', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/v1/gifs/search?q=happy%20cat&limit=3')
      .set('Authorization', BEARER)
      .set('X-Forwarded-For', IP)
      .set('X-Real-IP', IP)
      .set('Cookie', 'session=abc')
      .set('User-Agent', 'OMS/1.3.1 user u-officer-42')
      .set('Accept-Language', 'km-KH');
    expect(res.status).toBe(200);
    expect(s.fetch.calls).toHaveLength(1);
    const { url, init } = s.fetch.calls[0];
    const u = new URL(url);
    expect(u.origin + u.pathname).toBe('https://api.giphy.com/v1/gifs/search');
    expect([...u.searchParams.keys()].sort()).toEqual([
      'api_key',
      'limit',
      'q',
      'rating',
    ]);
    expect(u.searchParams.get('q')).toBe('happy cat');
    expect(u.searchParams.get('rating')).toBe('g');
    expect(init.headers).toEqual({ accept: 'application/json' });
    expect(init.redirect).toBe('error');
    const out = JSON.stringify(s.fetch.calls);
    for (const leak of [
      USER,
      IP,
      'Bearer',
      'eyJ',
      'session=abc',
      'OMS/1.3.1',
      'km-KH',
    ])
      expect(out).not.toContain(leak);
  });

  it('the key never shows in the answer, even when the provider echoes it; URLs are chat media URLs only', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/v1/gifs/search?q=dog')
      .set('Authorization', BEARER);
    expect(res.status).toBe(200);
    const raw = JSON.stringify(res.body);
    expect(raw).not.toContain(KEY);
    expect(raw).not.toContain('giphy.com');
    expect(raw).not.toContain('evil.example');
    expect(res.body.provider).toBe('giphy');
    expect(res.body.items).toHaveLength(3);
    const it0 = res.body.items[0];
    expect(Object.keys(it0).sort()).toEqual([
      'height',
      'id',
      'preview_url',
      'title',
      'url',
      'width',
    ]);
    expect(it0.url).toMatch(
      /^https:\/\/chat\.example\.gov\.kh\/api\/v1\/gifs\/m\/[A-Za-z0-9_.-]+\/abcDEF0xyz\/full$/,
    );
    expect(it0.preview_url).toMatch(/\/abcDEF0xyz\/preview$/);
    expect([it0.width, it0.height]).toEqual([356, 200]);
    expect(res.body.next).toBe('3');
  });

  it('the media route serves the provider bytes with our headers only, and calls the provider with no user data', async () => {
    const search = await request(app.getHttpServer())
      .get('/api/v1/gifs/search?q=media')
      .set('Authorization', BEARER);
    const path = new URL(search.body.items[1].url).pathname;
    const before = s.fetch.calls.length;
    const res = await request(app.getHttpServer())
      .get(path)
      .set('X-Forwarded-For', IP)
      .set('Cookie', 'session=abc')
      .set('Referer', 'https://oms.example/messages/secret-conv');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('image/gif');
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(res.headers['content-security-policy']).toBe("default-src 'none'");
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    const call = s.fetch.calls[before];
    expect(call.url).toBe('https://i.giphy.com/media/abcDEF1xyz/200.gif');
    expect(call.init.headers).toEqual({ accept: 'image/webp,image/gif' });
    const out = JSON.stringify(s.fetch.calls.slice(before));
    for (const leak of [USER, IP, 'session=abc', 'secret-conv', KEY])
      expect(out).not.toContain(leak);
  });

  it('no log line holds the key, the words, the user or an IP', () => {
    expect(s.logs.length).toBeGreaterThan(0);
    const all = s.logs.join('\n');
    for (const leak of [KEY, 'happy', 'cat', 'dog', USER, IP])
      expect(all).not.toContain(leak);
    for (const l of s.logs)
      expect(Object.keys(JSON.parse(l)).sort()).toEqual(
        expect.arrayContaining(['event', 'provider', 'status', 'ms']),
      );
  });

  it('a provider error answers 502 with no key, URL or provider text, and logs the status only', async () => {
    const e = setup({
      fetch: makeFetch(() => ({
        status: 403,
        body: `{"meta":{"msg":"bad key ${KEY}"}}`,
      })),
    });
    const err = await e.svc.search(USER, { q: 'x' }).catch((x) => x);
    expect(err.getStatus()).toBe(502);
    const raw =
      JSON.stringify(err.getResponse()) +
      String(err.message) +
      e.logs.join('\n');
    expect(raw).not.toContain(KEY);
    expect(raw).not.toContain('giphy.com');
    expect(raw).not.toContain('bad key');
    expect(JSON.parse(e.logs[0])).toMatchObject({
      event: 'chat.gif.search',
      status: 403,
    });
  });

  it('a network error or timeout carries no URL (it holds the key)', async () => {
    const boom = setup({
      fetch: {
        calls: [],
        f: async (url) => {
          throw new TypeError(`fetch failed ${url}`);
        },
      },
    });
    const e1 = await boom.svc.search(USER, { q: 'x' }).catch((x) => x);
    expect(e1.getStatus()).toBe(502);
    expect(JSON.stringify(e1.getResponse()) + e1.message).not.toContain(KEY);
    const slow = setup({
      fetch: {
        calls: [],
        f: async () => {
          throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
        },
      },
    });
    const e2 = await slow.svc.search(USER, { q: 'x' }).catch((x) => x);
    expect(e2.getStatus()).toBe(504);
    expect(slow.logs.join('')).not.toContain(KEY);
  });

  it('settings: GET and PUT never return the key; the log says set/kept/cleared only', async () => {
    const http = request(app.getHttpServer());
    const got = await http.get('/api/v1/server/gif-settings');
    expect(got.body).toEqual({
      provider: 'giphy',
      configured: true,
      enabled: true,
      key_last4: KEY.slice(-4),
    });
    const NEW = fakeKey('newkey');
    const put = await http
      .put('/api/v1/server/gif-settings')
      .send({ provider: 'giphy', api_key: NEW });
    expect(put.status).toBe(200);
    expect(JSON.stringify(put.body)).not.toContain(NEW);
    expect(put.body.key_last4).toBe(NEW.slice(-4));
    expect(s.rows[GIF_SETTING_KEY]).toMatch(/^g1\.k1test\./);
    expect(s.rows[GIF_SETTING_KEY]).not.toContain(NEW);
    expect(openGifKey(s.rows[GIF_SETTING_KEY], KR)).toBe(NEW);
    expect(s.logs.join('\n')).not.toContain(NEW);
    expect(s.logs.join('\n')).toContain('"key":"set"');
    const cleared = await http
      .put('/api/v1/server/gif-settings')
      .send({ provider: 'giphy', clear_key: true });
    expect(cleared.body).toEqual({
      provider: 'giphy',
      configured: false,
      enabled: true,
      key_last4: null,
    });
    expect(s.rows[GIF_SETTING_KEY]).toBeUndefined();
  });
});

describe('GIF proxy: flag, setup, input', () => {
  it('flag off (default): search and media answer 404 and the provider is never called', async () => {
    for (const v of [undefined, '', 'off', 'true', '1']) {
      const s = setup({
        env:
          v === undefined
            ? { CHAT_GIF_PROXY: undefined as any }
            : { CHAT_GIF_PROXY: v },
      });
      expect(
        (await s.svc.search(USER, { q: 'cat' }).catch((e) => e)).getStatus(),
      ).toBe(404);
      expect(
        (
          await s.svc.openMedia('t', 'abcDEF0xyz', 'full').catch((e) => e)
        ).getStatus(),
      ).toBe(404);
      expect(s.fetch.calls).toHaveLength(0);
      expect(s.prisma.settings.findMany).not.toHaveBeenCalled();
    }
  });

  it('on with no key, an unknown provider (tenor) or no CHAT_PUBLIC_URL: 503 GIF_NOT_CONFIGURED, no provider call', async () => {
    const cases = [
      setup({ settings: { [GIF_SETTING_PROVIDER]: 'giphy' } }),
      setup({
        settings: { [GIF_SETTING_PROVIDER]: 'tenor', [GIF_SETTING_KEY]: KEY },
      }),
      setup({
        settings: {
          [GIF_SETTING_PROVIDER]: 'giphy',
          [GIF_SETTING_KEY]: 'short',
        },
      }),
      setup({ env: { CHAT_PUBLIC_URL: '' } }),
      setup({ env: { CHAT_PUBLIC_URL: 'http://chat.example.gov.kh' } }),
    ];
    for (const s of cases) {
      const e = await s.svc.search(USER, { q: 'cat' }).catch((x) => x);
      expect(e.getStatus()).toBe(503);
      expect(e.getResponse().code).toBe('GIF_NOT_CONFIGURED');
      expect(s.fetch.calls).toHaveLength(0);
    }
  });

  it('bad input is 400 before any provider call', async () => {
    const s = setup();
    for (const input of [
      { q: '' },
      { q: '   ​ ' },
      { q: 'x'.repeat(51) },
      { q: ['a'] },
      { q: 'cat', limit: '0' },
      { q: 'cat', limit: '51' },
      { q: 'cat', limit: '2.5' },
      { q: 'cat', pos: '../x' },
      { q: 'cat', pos: 'abc' },
      { q: 'cat', pos: '5000' },
    ]) {
      const e = await s.svc.search(USER, input).catch((x) => x);
      expect(e.getStatus()).toBe(400);
    }
    expect(s.fetch.calls).toHaveLength(0);
  });

  it('the words are cleaned: control/invisible characters out, spaces collapsed, Khmer kept', () => {
    expect(cleanGifQuery('  ឆ្មា​  សប្បាយ\n ')).toBe('ឆ្មា សប្បាយ');
    expect(cleanGifQuery('a\u0000b‮c')).toBe('a b c');
    expect(cleanGifQuery('ក'.repeat(50))).toHaveLength(50);
  });

  it('pages: limit and offset go out; the last page has next null', async () => {
    const s = setup({
      fetch: makeFetch(() => ({
        status: 200,
        body: JSON.stringify({
          data: [{ id: 'abcd1', rating: 'g' }],
          pagination: { offset: 99, count: 1, total_count: 100 },
        }),
      })),
    });
    const page = await s.svc.search(USER, { q: 'cat', limit: '10', pos: '99' });
    const u = new URL(s.fetch.calls[0].url);
    expect(u.searchParams.get('limit')).toBe('10');
    expect(u.searchParams.get('offset')).toBe('99');
    expect(page.next).toBeNull();
  });

  it('an item rated above g or with a bad id is dropped', () => {
    const p = giphy.parse(
      {
        data: [
          { id: 'okid1', rating: 'g' },
          { id: 'pg13x', rating: 'pg-13' },
          { id: '../../x' },
          { id: 'r1234', rating: 'r' },
        ],
      },
      24,
      null,
    );
    expect(p.items.map((i) => i.id)).toEqual(['okid1']);
  });
});

describe('GIF proxy: cache and rate limits', () => {
  it('the same search within 10 min is served from the cache (case-insensitive); another page or after 10 min calls again', async () => {
    const s = setup();
    await s.svc.search(USER, { q: 'Cat' });
    await s.svc.search('other-user', { q: 'cat' });
    expect(s.fetch.calls).toHaveLength(1);
    await s.svc.search(USER, { q: 'cat', pos: '3' });
    expect(s.fetch.calls).toHaveLength(2);
    s.clock.add(10 * 60 * 1000 + 1);
    await s.svc.search(USER, { q: 'cat' });
    expect(s.fetch.calls).toHaveLength(3);
  });

  it("a cached page still gets this viewer's own media ticket", async () => {
    const s = setup();
    const a = await s.svc.search('viewer-a', { q: 'cat' });
    const b = await s.svc.search('viewer-b', { q: 'cat' });
    expect(a.items[0].url).not.toBe(b.items[0].url);
  });

  it('the 31st search in a minute is 429 (cached or not), per user', async () => {
    const s = setup();
    for (let i = 0; i < 30; i++) await s.svc.search(USER, { q: 'cat' });
    const e = await s.svc.search(USER, { q: 'cat' }).catch((x) => x);
    expect(e.getStatus()).toBe(429);
    await expect(
      s.svc.search('someone-else', { q: 'cat' }),
    ).resolves.toBeTruthy();
  });

  it('saving settings empties the cache', async () => {
    const s = setup();
    await s.svc.search(USER, { q: 'cat' });
    const other = fakeKey('other');
    await s.svc.putSettings({ provider: 'giphy', api_key: other });
    await s.svc.search(USER, { q: 'cat' });
    expect(s.fetch.calls).toHaveLength(2);
    expect(new URL(s.fetch.calls[1].url).searchParams.get('api_key')).toBe(
      other,
    );
  });
});

describe('GIF proxy: media route', () => {
  const ticketFor = (viewer: string, nowMs: number) =>
    signFileTicket(gifTicketKey(SECRET), viewer, Math.floor(nowMs / 1000));

  it('needs a GIF ticket: none, a forged one, an expired one or a P1d file ticket is 404 with no provider call', async () => {
    const s = setup();
    const now = s.clock.now();
    for (const t of [
      'nope',
      ticketFor(USER, now).replace(/.$/, (c) => (c === 'A' ? 'B' : 'A')),
      signFileTicket(fileTicketKey(SECRET), USER, Math.floor(now / 1000)),
    ]) {
      const e = await s.svc.openMedia(t, 'abcDEF0xyz', 'full').catch((x) => x);
      expect(e.getStatus()).toBe(404);
    }
    const old = ticketFor(USER, now);
    s.clock.add(3 * 3600 * 1000);
    expect(
      (
        await s.svc.openMedia(old, 'abcDEF0xyz', 'full').catch((x) => x)
      ).getStatus(),
    ).toBe(404);
    expect(s.fetch.calls).toHaveLength(0);
  });

  it('only a plain id and preview|full: no path or URL can be smuggled to the provider', async () => {
    const s = setup();
    const t = ticketFor(USER, s.clock.now());
    for (const [id, r] of [
      ['..', 'full'],
      ['abc/../../x', 'full'],
      ['abcDEF0xyz', 'original'],
      ['abcDEF0xyz', '200.gif'],
      ['https:', 'full'],
    ])
      expect(
        (await s.svc.openMedia(t, id, r).catch((x) => x)).getStatus(),
      ).toBe(404);
    expect(s.fetch.calls).toHaveLength(0);
  });

  it('preview and full map to fixed renditions on i.giphy.com; the bytes are cached for an hour', async () => {
    const s = setup({
      fetch: makeFetch(() => ({
        status: 200,
        body: Buffer.from('GIF89a'),
        headers: { 'content-type': 'image/gif' },
      })),
    });
    const t = ticketFor(USER, s.clock.now());
    await s.svc.openMedia(t, 'abcDEF0xyz', 'preview');
    await s.svc.openMedia(t, 'abcDEF0xyz', 'full');
    await s.svc.openMedia(t, 'abcDEF0xyz', 'full');
    expect(s.fetch.calls.map((c) => c.url)).toEqual([
      'https://i.giphy.com/media/abcDEF0xyz/100w.gif',
      'https://i.giphy.com/media/abcDEF0xyz/200.gif',
    ]);
  });

  it('refuses a non-image answer, an answer over 8 MB and a redirect off the media host', async () => {
    const html = setup({
      fetch: makeFetch(() => ({
        status: 200,
        body: '<script>',
        headers: { 'content-type': 'text/html' },
      })),
    });
    const big = setup({
      fetch: makeFetch(() => ({
        status: 200,
        body: Buffer.alloc(10),
        headers: {
          'content-type': 'image/gif',
          'content-length': String(9 * 1024 * 1024),
        },
      })),
    });
    const away = setup({
      fetch: makeFetch(() => ({
        status: 302,
        headers: { location: 'http://169.254.169.254/latest/meta-data' },
      })),
    });
    for (const s of [html, big, away]) {
      const e = await s.svc
        .openMedia(ticketFor(USER, s.clock.now()), 'abcDEF0xyz', 'full')
        .catch((x) => x);
      expect(e.getStatus()).toBe(502);
    }
    expect(away.fetch.calls).toHaveLength(1);
  });

  it('follows one redirect to another giphy media host, path only', async () => {
    const s = setup({
      fetch: makeFetch((url) =>
        url.startsWith('https://i.giphy.com/')
          ? {
              status: 301,
              headers: {
                location:
                  'https://media3.giphy.com/media/abcDEF0xyz/200.gif?cid=zzz',
              },
            }
          : {
              status: 200,
              body: Buffer.from('GIF89a'),
              headers: { 'content-type': 'image/gif' },
            },
      ),
    });
    const m = await s.svc.openMedia(
      ticketFor(USER, s.clock.now()),
      'abcDEF0xyz',
      'full',
    );
    expect(m.status).toBe(200);
    expect(s.fetch.calls[1].url).toBe(
      'https://media3.giphy.com/media/abcDEF0xyz/200.gif',
    );
    expect(s.fetch.calls[0].init.redirect).toBe('manual');
    expect(s.fetch.calls[1].init.redirect).toBe('error');
  });

  it('the 601st media load in a minute is 429 for that viewer', async () => {
    const s = setup({
      fetch: makeFetch(() => ({
        status: 200,
        body: Buffer.from('GIF89a'),
        headers: { 'content-type': 'image/gif' },
      })),
    });
    const t = ticketFor(USER, s.clock.now());
    for (let i = 0; i < 600; i++)
      await s.svc.openMedia(t, 'abcDEF0xyz', 'preview');
    expect(
      (
        await s.svc.openMedia(t, 'abcDEF0xyz', 'preview').catch((x) => x)
      ).getStatus(),
    ).toBe(429);
  });
});

describe('GIF settings validation', () => {
  it('provider must be giphy (tenor closed 2026-06-30); the key format is checked; key + clear together is 400', async () => {
    const s = setup();
    for (const input of [
      { provider: 'tenor', api_key: KEY },
      { provider: 'GIPHY' },
      { provider: 'giphy', api_key: 'short' },
      { provider: 'giphy', api_key: 'has space in it 0123456' },
      { provider: 'giphy', api_key: KEY, clear_key: true },
      {},
    ])
      expect(
        (await s.svc.putSettings(input as any).catch((x) => x)).getStatus(),
      ).toBe(400);
    expect(s.prisma.settings.upsert).not.toHaveBeenCalled();
  });
});

describe('GIF key at rest (PM 2026-12-05: never plain text)', () => {
  const forms = (k: string) => [
    k,
    k.toLowerCase(),
    Buffer.from(k).toString('base64'),
    Buffer.from(k).toString('base64url'),
    Buffer.from(k).toString('hex'),
    k.slice(0, 12),
    k.slice(-12),
  ];

  it('PUT stores a sealed row: no plain text, base64 or hex of the key; a fresh IV each time; opens only with the KEK', async () => {
    const s = setup({ settings: {} });
    const k = fakeKey('rest');
    await s.svc.putSettings({ provider: 'giphy', api_key: k });
    const row1 = s.rows[GIF_SETTING_KEY];
    for (const f of forms(k)) expect(row1).not.toContain(f);
    expect(row1).toMatch(/^g1\.k1test\.[A-Za-z0-9+/]+={0,2}$/);
    expect(row1.length).toBeLessThanOrEqual(255);
    // every write the mock DB saw holds no plain text either
    const written = JSON.stringify(s.prisma.settings.upsert.mock.calls);
    for (const f of forms(k)) expect(written).not.toContain(f);
    await s.svc.putSettings({ provider: 'giphy', api_key: k });
    expect(s.rows[GIF_SETTING_KEY]).not.toBe(row1);
    expect(openGifKey(row1, KR)).toBe(k);
    expect(() => openGifKey(row1, testKeyring())).toThrow();
    expect(() => openGifKey(row1, null)).toThrow();
  });

  it('a 128-character key still fits the VarChar(255) column', () => {
    const k = 'a'.repeat(128);
    expect(sealGifKey(k, KR).length).toBeLessThanOrEqual(255);
  });

  it('a plain-text row (old or hand-written) is never used: 503, no provider call, log names no key', async () => {
    const s = setup({
      raw: true,
      settings: { [GIF_SETTING_PROVIDER]: 'giphy', [GIF_SETTING_KEY]: KEY },
    });
    const e = await s.svc.search(USER, { q: 'cat' }).catch((x) => x);
    expect(e.getStatus()).toBe(503);
    expect(s.fetch.calls).toHaveLength(0);
    expect(s.logs.join('\n')).toContain('"problem":"not_sealed"');
    expect(s.logs.join('\n')).not.toContain(KEY);
    expect((await s.svc.settingsStatus()).configured).toBe(false);
  });

  it('a tampered row, one sealed with another KEK, or a wrapped message key is refused (503)', async () => {
    const good = sealGifKey(KEY, KR);
    const flip = (v: string) => {
      const [a, b, c] = v.split('.');
      const buf = Buffer.from(c, 'base64');
      buf[buf.length - 1] ^= 1;
      return `${a}.${b}.${buf.toString('base64')}`;
    };
    for (const row of [
      flip(good),
      sealGifKey(KEY, testKeyring()),
      wrapMessageKey(randomBytes(32), KR),
    ]) {
      const s = setup({
        raw: true,
        settings: { [GIF_SETTING_PROVIDER]: 'giphy', [GIF_SETTING_KEY]: row },
      });
      const e = await s.svc.search(USER, { q: 'cat' }).catch((x) => x);
      expect(e.getStatus()).toBe(503);
      expect(s.fetch.calls).toHaveLength(0);
    }
  });

  it('with no keyring a key is refused (503 GIF_KEYRING_REQUIRED) and nothing is written; clearing still works', async () => {
    const s = setup({ settings: {}, keyring: null });
    const k = fakeKey('nokr');
    const e = await s.svc
      .putSettings({ provider: 'giphy', api_key: k })
      .catch((x) => x);
    expect(e.getStatus()).toBe(503);
    expect(e.getResponse().code).toBe('GIF_KEYRING_REQUIRED');
    expect(JSON.stringify(e.getResponse())).not.toContain(k);
    expect(s.prisma.settings.upsert).not.toHaveBeenCalled();
    expect(s.rows).toEqual({});
    const c = await s.svc.putSettings({ provider: 'giphy', clear_key: true });
    expect(c.configured).toBe(false);
  });

  it('the status shows the last 4 characters only', async () => {
    const s = setup();
    const st = await s.svc.settingsStatus();
    expect(st.key_last4).toBe(KEY.slice(-4));
    expect(JSON.stringify(st)).not.toContain(KEY.slice(0, -4));
  });
});

describe('T2 web: trending and status', () => {
  it('trending calls Giphy trending with the key, limit, offset and rating=g only: no words, no user data', async () => {
    const s = setup();
    const page = await s.svc.trending(USER, { limit: '12', pos: '24' });
    expect(s.fetch.calls).toHaveLength(1);
    const u = new URL(s.fetch.calls[0].url);
    expect(u.origin + u.pathname).toBe(
      'https://api.giphy.com/v1/gifs/trending',
    );
    expect([...u.searchParams.keys()].sort()).toEqual(
      ['api_key', 'limit', 'offset', 'rating'].sort(),
    );
    expect(u.searchParams.get('rating')).toBe('g');
    expect(u.searchParams.get('limit')).toBe('12');
    expect(u.searchParams.get('offset')).toBe('24');
    expect(s.fetch.calls[0].init?.headers).toEqual({
      accept: 'application/json',
    });
    const json = JSON.stringify(page);
    expect(json).not.toContain(KEY);
    expect(json).not.toContain(USER);
    expect(page.items[0].preview_url).toMatch(
      /^https:\/\/chat\.example\.gov\.kh\/api\/v1\/gifs\/m\/[^/]+\/abcDEF0xyz\/preview$/,
    );
  });

  it('trending is cached apart from any search, and counts in the same per-user limit', async () => {
    const s = setup();
    await s.svc.trending(USER, {});
    await s.svc.trending(USER, {});
    expect(s.fetch.calls).toHaveLength(1);
    await s.svc.search(USER, { q: 'cat' });
    expect(s.fetch.calls).toHaveLength(2);
    expect(s.fetch.calls[1].url).toContain('/v1/gifs/search');
    for (let i = 0; i < 27; i++) await s.svc.trending(USER, {});
    const e = await s.svc.trending(USER, {}).catch((x) => x);
    expect(e.getStatus()).toBe(429);
  });

  it('trending: flag off 404, not set up 503, a bad page 400, all before any provider call', async () => {
    const off = setup({ env: { CHAT_GIF_PROXY: 'off' } });
    expect((await off.svc.trending(USER, {}).catch((e) => e)).getStatus()).toBe(
      404,
    );
    const noKey = setup({ settings: { [GIF_SETTING_PROVIDER]: 'giphy' } });
    expect(
      (await noKey.svc.trending(USER, {}).catch((e) => e)).getResponse().code,
    ).toBe('GIF_NOT_CONFIGURED');
    const s = setup();
    for (const input of [
      { pos: '5000' },
      { pos: 'a/b' },
      { limit: '0' },
      { limit: '51' },
    ])
      expect(
        (await s.svc.trending(USER, input).catch((e) => e)).getStatus(),
      ).toBe(400);
    expect([
      ...off.fetch.calls,
      ...noKey.fetch.calls,
      ...s.fetch.calls,
    ]).toHaveLength(0);
  });

  it('status: flag off 404; on = enabled only with a provider, a readable key and a public URL; never the key', async () => {
    const off = setup({ env: { CHAT_GIF_PROXY: 'off' } });
    expect((await off.svc.status().catch((e) => e)).getStatus()).toBe(404);
    const on = await setup().svc.status();
    expect(on).toEqual({ enabled: true });
    expect(JSON.stringify(on)).not.toContain(KEY.slice(-4));
    expect(
      await setup({
        settings: { [GIF_SETTING_PROVIDER]: 'giphy' },
      }).svc.status(),
    ).toEqual({ enabled: false });
    expect(
      await setup({
        settings: { [GIF_SETTING_PROVIDER]: 'giphy', [GIF_SETTING_KEY]: KEY },
        raw: true,
      }).svc.status(),
    ).toEqual({ enabled: false });
    expect(await setup({ env: { CHAT_PUBLIC_URL: '' } }).svc.status()).toEqual({
      enabled: false,
    });
  });

  it('the controller routes trending and status as the signed-in user', async () => {
    const s = setup();
    const c = new GifsController(s.svc);
    const page = await c.trending({ user: { id: USER } }, { limit: '5' });
    expect(page.items.length).toBeGreaterThan(0);
    expect(await c.status()).toEqual({ enabled: true });
  });
});
