/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return, @typescript-eslint/require-await */
import { HttpException } from '@nestjs/common';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import {
  Answer,
  PREVIEW_BODY_MAX,
  PreviewError,
  Requester,
  checkUrl,
  cleanText,
  fetchLinkPreview,
  firstUrl,
  ipAllowed,
  parsePreview,
  metaTags,
  stripTags,
  titleText,
  pinnedRequester,
} from './link-preview.fetcher';
import {
  LinkPreviewService,
  PREVIEW_CONCURRENT_MAX,
  linkPreviewOn,
} from './link-preview.service';
import { MessageResponseDto, SendMessageDto } from './messages.model';
import { MessagesService } from './messages.service';
import { WsSendMessageDto } from '../chat/chat.model';
import { validateDto } from '../../common/utils/validate-dto.util';
import { encryptMessageContent } from '../../common/utils/message-crypto.util';
import { setMessageKeyringForTest } from '../../common/utils/message-keyring';

// P3e (messages-telegram, G's server order 2026-12-05; PM SSRF rules): link previews fetched by the server only.

beforeAll(() =>
  setMessageKeyringForTest({
    activeId: 'k1',
    keys: new Map([['k1', randomBytes(32)]]),
  }),
);
afterAll(() => setMessageKeyringForTest(undefined));

const HTML = `<!doctype html><html><head>
<title>Fallback title</title>
<script>document.write('<meta property="og:title" content="EVIL">')</script>
<!-- <meta property="og:description" content="hidden"> -->
<meta property="og:title" content="Ministry &amp; <b>News</b>">
<meta name="description" content='Budget 2027 &#x1F4B0; approved'>
<meta property="og:site_name" content="MOI">
</head><body>${'x'.repeat(100)}</body></html>`;

const answer = (over: Partial<Answer> & { html?: string } = {}): Answer => ({
  status: 200,
  headers: { 'content-type': 'text/html; charset=utf-8' },
  body: (async function* () {
    yield Buffer.from(over.html ?? HTML);
  })(),
  destroy: () => undefined,
  ...over,
});
const PUBLIC = [{ address: '93.184.216.34', family: 4 as const }];
const resolveTo = (addrs: { address: string; family: 4 | 6 }[]) =>
  jest.fn(async () => addrs);
const miss = async (p: Promise<unknown>) =>
  ((await p.catch((e: unknown) => e)) as PreviewError).miss;

describe('address rules (v4 + v6)', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '255.255.255.255',
    '198.18.0.1',
    '192.0.2.1',
    '::1',
    '::',
    'fe80::1',
    'fd00:ec2::254',
    'fc00::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:10.0.0.1',
    '64:ff9b::7f00:1',
    '2002:7f00:1::1',
    '2001:db8::1',
    '2001::1',
    'not-an-ip',
  ])('%s is refused', (ip) => expect(ipAllowed(ip)).toBe(false));
  it.each([
    '93.184.216.34',
    '8.8.8.8',
    '172.32.0.1',
    '2606:2800:220:1:248:1893:25c8:1946',
    '2404:6800:4003::200e',
  ])('%s is public', (ip) => expect(ipAllowed(ip)).toBe(true));
});

describe('link rules', () => {
  it('http/https on 80/443 only, no credentials, ≤ 2048, fragment dropped', () => {
    expect(checkUrl('https://moi.gov.kh/a?b=1#frag')?.toString()).toBe(
      'https://moi.gov.kh/a?b=1',
    );
    expect(checkUrl('http://moi.gov.kh:80/')).not.toBeNull();
    expect(checkUrl('https://moi.gov.kh:443/')).not.toBeNull();
    for (const bad of [
      'ftp://x.kh/',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'gopher://x/',
      'http://x.kh:8080/',
      'https://x.kh:22/',
      'http://user:pw@x.kh/',
      'https://' + 'a'.repeat(2050) + '.kh',
      'not a url',
    ])
      expect(checkUrl(bad)).toBeNull();
  });
  it('first link in a text, trailing punctuation left out', () => {
    expect(firstUrl('See https://moi.gov.kh/news/1. Thanks')).toBe(
      'https://moi.gov.kh/news/1',
    );
    expect(firstUrl('(https://a.kh/x?y=1), http://b.kh')).toBe(
      'https://a.kh/x?y=1',
    );
    expect(firstUrl('no link here')).toBeNull();
    expect(firstUrl(null)).toBeNull();
  });
});

describe('fetch (SSRF rules)', () => {
  it('reads title/description/site from the head; scripts and comments never count; plain text only', async () => {
    const request = jest.fn<ReturnType<Requester>, Parameters<Requester>>(
      async () => answer(),
    );
    const p = await fetchLinkPreview('https://moi.gov.kh/n', {
      resolve: resolveTo(PUBLIC),
      request,
    });
    expect(p).toEqual({
      url: 'https://moi.gov.kh/n',
      site_name: 'MOI',
      title: 'Ministry & News',
      description: 'Budget 2027 💰 approved',
    });
    expect(request.mock.calls[0][1]).toEqual(PUBLIC[0]); // the checked address is the one connected to
  });
  it('a name with ANY private address is refused before connecting (no picking the public one)', async () => {
    const request = jest.fn();
    expect(
      await miss(
        fetchLinkPreview('https://evil.kh/', {
          resolve: resolveTo([...PUBLIC, { address: '10.0.0.5', family: 4 }]),
          request,
        }),
      ),
    ).toBe('blocked_ip');
    expect(
      await miss(
        fetchLinkPreview('http://169.254.169.254/latest/meta-data/', {
          request,
        }),
      ),
    ).toBe('blocked_ip');
    expect(await miss(fetchLinkPreview('http://[::1]/', { request }))).toBe(
      'blocked_ip',
    );
    expect(
      await miss(fetchLinkPreview('http://[::ffff:127.0.0.1]/', { request })),
    ).toBe('blocked_ip');
    expect(await miss(fetchLinkPreview('http://127.1/', { request }))).toBe(
      'blocked_ip',
    );
    expect(request).not.toHaveBeenCalled();
  });
  it('DNS resolved once per hop; a failure is a miss', async () => {
    const resolve = jest.fn(async () => {
      throw new Error('ENOTFOUND');
    });
    expect(
      await miss(
        fetchLinkPreview('https://nope.kh/', { resolve, request: jest.fn() }),
      ),
    ).toBe('dns');
    const once = resolveTo(PUBLIC);
    await fetchLinkPreview('https://moi.gov.kh/', {
      resolve: once,
      request: async () => answer(),
    });
    expect(once).toHaveBeenCalledTimes(1);
  });
  it('every redirect is checked again: to a private address, to another port, to ftp; at most 3', async () => {
    const to = (loc: string) => async () =>
      answer({ status: 302, headers: { location: loc } });
    const resolve = jest.fn(async (h: string) =>
      h === 'inside.kh'
        ? [{ address: '192.168.0.9', family: 4 as const }]
        : PUBLIC,
    );
    const r1 = jest.fn(to('http://inside.kh/admin'));
    expect(
      await miss(fetchLinkPreview('https://a.kh/', { resolve, request: r1 })),
    ).toBe('blocked_ip');
    expect(r1).toHaveBeenCalledTimes(1); // never connected to inside.kh
    expect(
      await miss(
        fetchLinkPreview('https://a.kh/', {
          resolve,
          request: to('http://a.kh:8080/'),
        }),
      ),
    ).toBe('url');
    expect(
      await miss(
        fetchLinkPreview('https://a.kh/', {
          resolve,
          request: to('ftp://a.kh/'),
        }),
      ),
    ).toBe('url');
    expect(
      await miss(
        fetchLinkPreview('https://a.kh/', {
          resolve,
          request: to('http://127.0.0.1/'),
        }),
      ),
    ).toBe('blocked_ip');
    const loop = jest.fn(to('/again'));
    expect(
      await miss(fetchLinkPreview('https://a.kh/', { resolve, request: loop })),
    ).toBe('redirects');
    expect(loop).toHaveBeenCalledTimes(4); // the first answer + 3 redirects
    let n = 0;
    const thenOk = async () =>
      n++ < 2
        ? answer({ status: 301, headers: { location: `https://b.kh/${n}` } })
        : answer();
    expect(
      (await fetchLinkPreview('https://a.kh/', { resolve, request: thenOk }))
        .url,
    ).toBe('https://a.kh/'); // the link as written
  });
  it('HTML only, no encoded bodies, 2xx only, a time limit', async () => {
    const r = resolveTo(PUBLIC);
    expect(
      await miss(
        fetchLinkPreview('https://a.kh/', {
          resolve: r,
          request: async () =>
            answer({ headers: { 'content-type': 'application/json' } }),
        }),
      ),
    ).toBe('type');
    expect(
      await miss(
        fetchLinkPreview('https://a.kh/', {
          resolve: r,
          request: async () =>
            answer({
              headers: {
                'content-type': 'text/html',
                'content-encoding': 'gzip',
              },
            }),
        }),
      ),
    ).toBe('encoding');
    expect(
      await miss(
        fetchLinkPreview('https://a.kh/', {
          resolve: r,
          request: async () => answer({ status: 500 }),
        }),
      ),
    ).toBe('status');
    const hang: Requester = (_u, _to, signal) =>
      new Promise((_, reject) =>
        signal.addEventListener('abort', () => reject(new Error('aborted'))),
      );
    expect(
      await miss(
        fetchLinkPreview('https://a.kh/', {
          resolve: r,
          request: hang,
          timeoutMs: 50,
        }),
      ),
    ).toBe('timeout');
    expect(
      await miss(
        fetchLinkPreview('https://a.kh/', {
          resolve: r,
          request: async () =>
            answer({ html: '<html><head></head><body>hi</body>' }),
        }),
      ),
    ).toBe('no_meta');
  });
  it('reads at most 256 KB, stops at </head>', async () => {
    let pulled = 0;
    const big = (async function* () {
      for (let i = 0; i < 100; i++) {
        pulled++;
        yield Buffer.from(`<!-- ${'x'.repeat(64 * 1024)} -->`);
      }
    })();
    expect(
      await miss(
        fetchLinkPreview('https://a.kh/', {
          resolve: resolveTo(PUBLIC),
          request: async () => answer({ body: big }),
        }),
      ),
    ).toBe('no_meta');
    expect(pulled).toBeLessThanOrEqual(
      Math.ceil(PREVIEW_BODY_MAX / (64 * 1024)) + 1,
    );
    let after = 0;
    const early = (async function* () {
      yield Buffer.from('<head><title>T</title></head>');
      after++;
      yield Buffer.from('<body>never read</body>');
    })();
    await fetchLinkPreview('https://a.kh/', {
      resolve: resolveTo(PUBLIC),
      request: async () => answer({ body: early }),
    });
    expect(after).toBe(0);
  });
  it('values: tags and control characters dropped, capped by characters', () => {
    expect(cleanText('<img src=x onerror=alert(1)>Hi\u202e there', 50)).toBe(
      'Hi there',
    );
    expect(cleanText('&lt;script&gt;x', 50)).toBe('x'); // an encoded tag is dropped too
    expect(cleanText('a &amp; b', 50)).toBe('a & b');
    expect(cleanText('ក'.repeat(400), 300)!.length).toBe(300);
    expect(parsePreview('<head></head>', new URL('https://a.kh'))).toBeNull();
    expect(
      parsePreview(
        '<head><title>Only</title></head>',
        new URL('https://www.a.kh/x'),
      ),
    ).toMatchObject({ title: 'Only', site_name: 'a.kh', description: null });
  });
});

describe('the real request: pinned to the checked address, nothing of the user sent', () => {
  let server: http.Server;
  let port = 0;
  const seen: http.IncomingHttpHeaders[] = [];
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      seen.push(req.headers);
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(HTML);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => new Promise((r) => server.close(r)));
  it('a name that does not resolve still reaches the pinned address; only the fixed headers go out', async () => {
    const ctl = new AbortController();
    const res = await pinnedRequester(
      new URL(`http://moi.invalid:${port}/p`),
      { address: '127.0.0.1', family: 4 },
      ctl.signal,
    );
    expect(res.status).toBe(200);
    res.destroy();
    expect(seen[0].host).toBe(`moi.invalid:${port}`);
    expect(Object.keys(seen[0]).sort()).toEqual([
      'accept',
      'accept-encoding',
      'connection',
      'host',
      'user-agent',
    ]);
    expect(seen[0]['accept-encoding']).toBe('identity');
  });
  it('end to end through the policy: loopback is refused even though the server is there', async () => {
    const before = seen.length;
    expect(await miss(fetchLinkPreview(`http://127.0.0.1:80/`))).toBe(
      'blocked_ip',
    );
    expect(seen.length).toBe(before);
  });
});

describe('service: flag, cache, storage, events', () => {
  const room = {
    hash: 'c',
    members: [
      { user_id: 'me', left_at: null },
      { user_id: 'sok', left_at: null },
    ],
  };
  function make(on = true) {
    const rows: any[] = [];
    // sec P3 #3: the message as the database holds it now (by default: as it was posted or edited)
    const now: {
      text: string | null;
      deleted_at: Date | null;
      fixed: boolean;
    } = { text: null, deleted_at: null, fixed: false };
    const prisma = {
      messages: {
        findUnique: jest.fn(async () => ({
          deleted_at: now.deleted_at,
          ...encryptMessageContent(now.text),
        })),
      },
      message_link_previews: {
        upsert: jest.fn(async ({ create }: any) => rows.push(create)),
        deleteMany: jest.fn(async () => ({ count: rows.splice(0).length })),
      },
    };
    const events = {
      broadcastToConversation: jest.fn(),
      safeBroadcast: (f: () => void) => f(),
    };
    const svc = new LinkPreviewService(prisma as never, events as never);
    svc.enabled = on;
    const fetcher = jest.fn(async (url: string) => ({
      url,
      site_name: 'MOI',
      title: 'T',
      description: null,
    }));
    svc.fetcher = fetcher;
    for (const k of ['attach', 'refresh'] as const) {
      const real = svc[k].bind(svc) as (...a: unknown[]) => Promise<unknown>;
      svc[k] = (async (m: { content?: string | null }, ...rest: unknown[]) => {
        if (!now.fixed) now.text = m.content ?? null;
        return real(m, ...rest);
      }) as never;
    }
    return { svc, prisma, events, rows, fetcher, now };
  }
  it('off by default; off = no fetch at all and the lookup is 404', async () => {
    expect(linkPreviewOn({})).toBe(false);
    expect(linkPreviewOn({ CHAT_LINK_PREVIEW: 'ON ' })).toBe(true);
    const t = make(false);
    const e = (await t.svc
      .lookup('https://a.kh')
      .catch((x: unknown) => x)) as HttpException;
    expect(e.getStatus()).toBe(404);
    await t.svc.attach({ id: 1, hash: 'm', content: 'https://a.kh' }, room);
    expect(t.fetcher).not.toHaveBeenCalled();
  });
  it('one fetch per link: cached, shared while running; misses cached too; at most 8 at once', async () => {
    const t = make();
    await Promise.all([
      t.svc.preview('https://a.kh/x'),
      t.svc.preview('https://a.kh/x#y'),
    ]);
    await t.svc.preview('https://a.kh/x');
    expect(t.fetcher).toHaveBeenCalledTimes(1);
    t.fetcher.mockRejectedValueOnce(new PreviewError('blocked_ip'));
    expect(await t.svc.preview('http://inside.kh/')).toBeNull();
    expect(await t.svc.preview('http://inside.kh/')).toBeNull();
    expect(t.fetcher).toHaveBeenCalledTimes(2);
    const u = make();
    let release!: () => void;
    u.fetcher.mockImplementation(
      () =>
        new Promise(
          (r) =>
            (release = () =>
              r({ url: '', site_name: '', title: 'x', description: null })),
        ),
    );
    const many = Array.from({ length: PREVIEW_CONCURRENT_MAX + 3 }, (_, i) =>
      u.svc.preview(`https://s${i}.kh/`),
    );
    expect(u.fetcher).toHaveBeenCalledTimes(PREVIEW_CONCURRENT_MAX);
    release();
    await Promise.race([
      Promise.all(many),
      new Promise((r) => setTimeout(r, 20)),
    ]);
  });
  it('after a send: stored encrypted, announced to the conversation; link_preview false or no link = nothing', async () => {
    const t = make();
    await t.svc.attach(
      { id: 1, hash: 'm1', content: 'look https://moi.gov.kh/a' },
      room,
    );
    expect(JSON.stringify(t.rows[0])).not.toContain('moi.gov.kh');
    expect(t.events.broadcastToConversation).toHaveBeenCalledWith(
      'c',
      ['me', 'sok'],
      'message:link_preview',
      {
        conversation_hash: 'c',
        message_hash: 'm1',
        link_preview: {
          url: 'https://moi.gov.kh/a',
          site_name: 'MOI',
          title: 'T',
          description: null,
        },
      },
    );
    await t.svc.attach(
      { id: 2, hash: 'm2', content: 'https://b.kh' },
      room,
      false,
    );
    await t.svc.attach({ id: 3, hash: 'm3', content: 'no link' }, room);
    expect(t.rows).toHaveLength(1);
  });
  it('after an edit that drops the link: the old preview goes and the members are told (null)', async () => {
    const t = make();
    await t.svc.attach({ id: 1, hash: 'm1', content: 'https://a.kh' }, room);
    await t.svc.refresh({ id: 1, hash: 'm1', content: 'plain now' }, room);
    expect(t.rows).toHaveLength(0);
    expect(t.events.broadcastToConversation.mock.calls.at(-1)![3]).toEqual({
      conversation_hash: 'c',
      message_hash: 'm1',
      link_preview: null,
    });
  });
  it('after an edit to another link: replaced in place (upsert), never a null in between', async () => {
    const t = make();
    await t.svc.attach({ id: 1, hash: 'm1', content: 'https://a.kh' }, room);
    await t.svc.refresh(
      { id: 1, hash: 'm1', content: 'now https://b.kh' },
      room,
    );
    expect(t.prisma.message_link_previews.deleteMany).not.toHaveBeenCalled();
    expect(t.prisma.message_link_previews.upsert).toHaveBeenCalledTimes(2);
    expect(
      t.events.broadcastToConversation.mock.calls.map(
        (c: any[]) => c[3].link_preview?.url,
      ),
    ).toEqual(['https://a.kh/', 'https://b.kh/']);
  });

  it('sec P3 #3: unsent while the link was fetched: nothing stored, nothing announced', async () => {
    const t = make();
    t.now.fixed = true;
    t.now.text = 'see https://a.kh';
    t.now.deleted_at = new Date();
    expect(
      await t.svc.attach(
        { id: 1, hash: 'm1', content: 'see https://a.kh' },
        room,
      ),
    ).toBe(false);
    expect(t.prisma.message_link_previews.upsert).not.toHaveBeenCalled();
    expect(t.events.broadcastToConversation).not.toHaveBeenCalled();
  });

  it('sec P3 #3: edited to another link while fetching: the late preview is dropped, the newer one is kept', async () => {
    const t = make();
    t.now.fixed = true;
    t.now.text = 'now https://b.kh';
    await t.svc.refresh(
      { id: 1, hash: 'm1', content: 'old https://a.kh' },
      room,
    );
    expect(t.prisma.message_link_previews.upsert).not.toHaveBeenCalled();
    // stale is not "no link": the newer edit's own preview is never removed by the late one
    expect(t.prisma.message_link_previews.deleteMany).not.toHaveBeenCalled();
    expect(t.events.broadcastToConversation).not.toHaveBeenCalled();
  });

  it('sec P3 #3: unsent between the check and the write: taken back (by its own payload), never announced', async () => {
    const t = make();
    t.now.fixed = true;
    t.now.text = 'https://a.kh';
    t.prisma.messages.findUnique
      .mockImplementationOnce(async () => ({
        deleted_at: null,
        ...encryptMessageContent('https://a.kh'),
      }))
      .mockImplementationOnce(async () => ({
        deleted_at: new Date(),
        ...encryptMessageContent('https://a.kh'),
      }));
    expect(
      await t.svc.attach({ id: 1, hash: 'm1', content: 'https://a.kh' }, room),
    ).toBe(false);
    expect(t.prisma.message_link_previews.upsert).toHaveBeenCalledTimes(1);
    const del = t.prisma.message_link_previews.deleteMany.mock
      .calls[0] as any[];
    expect(del[0].where).toEqual({
      message_id: 1,
      payload: expect.any(String),
    });
    expect(t.events.broadcastToConversation).not.toHaveBeenCalled();
  });

  it('sec P3 #4: an edit with the preview turned off only removes (no fetch)', async () => {
    const t = make();
    await t.svc.attach({ id: 1, hash: 'm1', content: 'https://a.kh' }, room);
    t.fetcher.mockClear();
    await t.svc.refresh(
      { id: 1, hash: 'm1', content: 'https://b.kh' },
      room,
      false,
    );
    expect(t.fetcher).not.toHaveBeenCalled();
    expect(t.prisma.message_link_previews.deleteMany).toHaveBeenCalledTimes(1);
    expect(
      (t.events.broadcastToConversation.mock.calls.at(-1) as any[])[3]
        .link_preview,
    ).toBeNull();
  });
});

describe('sec P3 #1 linear parsing (no ReDoS)', () => {
  it('stripTags = replace(/<[^>]*>/g, " ") on random inputs', () => {
    const abc = '<>a "/';
    for (let n = 0; n < 3000; n++) {
      let s = '';
      for (let i = 0; i < n % 24; i++)
        s += abc[Math.floor(Math.random() * abc.length)];
      expect(stripTags(s)).toBe(s.replace(/<[^>]*>/g, ' '));
    }
  });

  it('titleText and metaTags read normal heads as before', () => {
    const head =
      '<title lang="km">A &amp; B</title><meta name="x" content="a>b"><META property="og:title" content=\'T\'>';
    expect(titleText(head)).toBe('A &amp; B');
    expect(metaTags(head)).toEqual([
      '<meta name="x" content="a>b">',
      '<META property="og:title" content=\'T\'>',
    ]);
    expect(titleText('<title>no end')).toBeUndefined();
    expect(metaTags('<meta a="unclosed>')).toEqual([]);
  });

  it.each([
    [
      'a value full of "<"',
      `<meta property="og:title" content="${'<'.repeat(250_000)}">`,
    ],
    ['many <title with no end', '<title>' + '<title'.repeat(40_000)],
    ['many <meta with no end', '<meta '.repeat(40_000)],
    ['one long attribute name', `<meta ${'a'.repeat(250_000)}>`],
    ['an unclosed quote', `<meta a="${'x'.repeat(250_000)}`],
    ['many "<" in the head', '<'.repeat(260_000)],
  ])('256 KB of %s parses in well under a second', (_n, html) => {
    const t0 = Date.now();
    parsePreview(html, new URL('https://a.kh'));
    cleanText(html, 300);
    expect(Date.now() - t0).toBeLessThan(500);
  });
});

describe('messages: the hook and the field', () => {
  it('the response opens the stored preview; a deleted message shows none', () => {
    const sealed = encryptMessageContent(
      JSON.stringify({
        url: 'https://a.kh',
        site_name: 'a.kh',
        title: 'T',
        description: null,
      }),
    );
    const row = {
      id: 1,
      hash: 'm',
      sender_id: 'me',
      conversation_id: 7,
      message_conent: null,
      message_key: null,
      created_at: new Date(),
      link_preview: {
        payload: sealed.message_conent,
        payload_key: sealed.message_key,
      },
    };
    expect(new MessageResponseDto(row as never, '').link_preview).toMatchObject(
      { title: 'T' },
    );
    expect(
      new MessageResponseDto({ ...row, deleted_at: new Date() } as never, '')
        .link_preview,
    ).toBeNull();
    expect(
      new MessageResponseDto({ ...row, link_preview: null } as never, '')
        .link_preview,
    ).toBeNull();
  });
  it('a send asks for the preview after the message is out, passing link_preview:false through', async () => {
    const attach = jest.fn(async () => true);
    const create = jest.fn(async ({ data }: any) => ({
      id: 9,
      hash: data.hash,
      conversation_id: 7,
      sender_id: 'me',
      ...data,
      created_at: new Date(),
    }));
    const svc = new MessagesService(
      { messages: { create } } as never,
      { getFileBaseUrl: jest.fn().mockResolvedValue('') } as never,
      {
        assertNotPendingRequester: jest.fn(),
        assertMembership: jest
          .fn()
          .mockResolvedValue({ id: 7, hash: 'c', type: 'group', members: [] }),
      } as never,
      {
        notifyUsers: jest.fn(),
        broadcastToConversation: jest.fn(),
        safeBroadcast: (f: () => void) => f(),
      } as never,
      { assertNotBlocked: jest.fn() } as never,
      { send: jest.fn() } as never,
      undefined,
      { attach } as never,
    );
    await svc.sendMessage('me', 'c', { content: 'https://a.kh' });
    await svc.sendMessage('me', 'c', {
      content: 'https://a.kh',
      link_preview: false,
    });
    expect(attach.mock.calls.map((c: any[]) => c[2])).toEqual([true, false]);
  });
  it('link_preview must be a boolean (REST and socket)', async () => {
    await expect(
      validateDto(SendMessageDto, { content: 'x', link_preview: 'no' }),
    ).rejects.toThrow();
    await expect(
      validateDto(WsSendMessageDto, {
        conversation_hash: 'c',
        body: 'x',
        link_preview: false,
      }),
    ).resolves.toBeTruthy();
  });
});
