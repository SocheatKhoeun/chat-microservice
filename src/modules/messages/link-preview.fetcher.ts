import { promises as dns } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';

/**
 * P3e B20 (messages-telegram, G's server order 2026-12-05; PM SSRF rules 2026-12-05): the server-side fetcher for
 * link previews. Only the server fetches; a client never supplies a preview, only the link.
 *
 * - http/https only, ports 80/443 only, no user:password@ in the link, at most 2048 characters.
 * - DNS is resolved ONCE per hop and the connection goes to that address (pinned lookup; TLS still checks the
 *   certificate for the host name), so a name cannot resolve to a public address for the check and a private one
 *   for the connection. Every address the name has must be public: private, loopback, link-local, metadata, CGNAT,
 *   multicast, documentation and reserved ranges are refused, IPv4 and IPv6 (IPv6 only from 2000::/3, without
 *   6to4/Teredo/doc/ORCHID; v4-mapped and NAT64 are outside 2000::/3, so refused).
 * - Redirects are followed by hand, at most 3, each one checked again from the start (scheme, port, DNS, ranges).
 * - 5 s for the whole fetch; the answer must be text/html (or xhtml), with no content-encoding (we ask for
 *   identity, so no decompression bomb); at most 256 KB is read, and reading stops after </head>.
 * - Sent headers: a fixed user-agent, accept and accept-encoding only: never cookies, auth or anything from the user.
 * - From the HTML only <title> and meta og:/twitter:/description are read, after scripts, styles and comments are
 *   cut out; the values come back as plain text (entities decoded, tags dropped, length capped). No image.
 */
export const PREVIEW_URL_MAX = 2048;
export const PREVIEW_TIMEOUT_MS = 5000;
export const PREVIEW_BODY_MAX = 256 * 1024;
export const PREVIEW_REDIRECTS_MAX = 3;
export const PREVIEW_TITLE_MAX = 200;
export const PREVIEW_DESCRIPTION_MAX = 300;
export const PREVIEW_SITE_MAX = 100;
const USER_AGENT = 'OMSChatLinkPreview/1.0';

export type LinkPreview = {
  url: string;
  site_name: string;
  title: string | null;
  description: string | null;
};

/** Why a link got no preview (logged as a code; the link itself is never logged). */
export type PreviewMiss =
  | 'url'
  | 'dns'
  | 'blocked_ip'
  | 'redirects'
  | 'status'
  | 'type'
  | 'encoding'
  | 'timeout'
  | 'network'
  | 'no_meta';
export class PreviewError extends Error {
  constructor(readonly miss: PreviewMiss) {
    super(miss);
  }
}

const V4_BLOCKED: [string, number][] = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local, cloud metadata 169.254.169.254
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];
const V6_BLOCKED_IN_GLOBAL: [string, number][] = [
  ['2001::', 32], // Teredo
  ['2001:10::', 28],
  ['2001:20::', 28],
  ['2001:db8::', 32],
  ['2002::', 16], // 6to4 (may carry a private v4)
];
const blocked = new BlockList();
for (const [a, p] of V4_BLOCKED) blocked.addSubnet(a, p, 'ipv4');
for (const [a, p] of V6_BLOCKED_IN_GLOBAL) blocked.addSubnet(a, p, 'ipv6');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

/** A public address we may connect to. */
export function ipAllowed(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, 'ipv4');
  if (family === 6)
    return globalV6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
  return false;
}

/** The link if it may be fetched at all (scheme, port, no credentials, length); the fragment is dropped. */
export function checkUrl(raw: string): URL | null {
  if (typeof raw !== 'string' || raw.length > PREVIEW_URL_MAX) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.username || u.password) return null;
  const port = u.port || (u.protocol === 'http:' ? '80' : '443');
  if (!['80', '443'].includes(port)) return null;
  if (!u.hostname) return null;
  u.hash = '';
  return u;
}

/** The first http(s) link in a message text (trailing punctuation left out). */
export function firstUrl(text: string | null | undefined): string | null {
  if (!text) return null;
  const m = /\bhttps?:\/\/[^\s<>"'`]+/i.exec(text);
  if (!m) return null;
  const url = m[0].replace(/[.,;:!?)\]}]+$/u, '');
  return url.length <= PREVIEW_URL_MAX ? url : null;
}

export type Address = { address: string; family: 4 | 6 };
export type Resolver = (host: string) => Promise<Address[]>;
export type Answer = {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: AsyncIterable<Buffer>;
  destroy: () => void;
};
export type Requester = (
  u: URL,
  to: Address,
  signal: AbortSignal,
) => Promise<Answer>;

const hostOf = (u: URL) => u.hostname.replace(/^\[|\]$/g, '');

export const systemResolver: Resolver = async (host) => {
  const all = await dns.lookup(host, { all: true, verbatim: true });
  return all.map((a) => ({
    address: a.address,
    family: a.family === 6 ? 6 : 4,
  }));
};

/** GET u from exactly this address (the pinned lookup), with the fixed headers and nothing else. */
export const pinnedRequester: Requester = (u, to, signal) =>
  new Promise((resolve, reject) => {
    const host = hostOf(u);
    const secure = u.protocol === 'https:';
    const req = (secure ? https : http).request(
      {
        protocol: u.protocol,
        hostname: host,
        port: u.port || (secure ? 443 : 80),
        path: `${u.pathname}${u.search}`,
        method: 'GET',
        agent: false,
        signal,
        headers: {
          'user-agent': USER_AGENT,
          accept: 'text/html,application/xhtml+xml;q=0.9',
          'accept-encoding': 'identity',
        },
        ...(secure && !isIP(host) ? { servername: host } : {}),
        // the address checked above, never a second DNS answer
        lookup: ((
          _h: string,
          opts: { all?: boolean },
          cb: (...a: unknown[]) => void,
        ) =>
          opts?.all
            ? cb(null, [{ address: to.address, family: to.family }])
            : cb(null, to.address, to.family)) as never,
      },
      (res) =>
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: res,
          destroy: () => res.destroy(),
        }),
    );
    req.on('error', reject);
    req.end();
  });

export type FetchDeps = {
  resolve?: Resolver;
  request?: Requester;
  allowIp?: (address: string) => boolean;
  timeoutMs?: number;
};

const header = (h: Answer['headers'], name: string) => {
  const v = h[name];
  return (Array.isArray(v) ? v[0] : v) ?? '';
};

/** Fetch a link's HTML head under the rules above and read its preview. Throws PreviewError on any miss. */
export async function fetchLinkPreview(
  raw: string,
  deps: FetchDeps = {},
): Promise<LinkPreview> {
  const resolve = deps.resolve ?? systemResolver;
  const request = deps.request ?? pinnedRequester;
  const allowIp = deps.allowIp ?? ipAllowed;
  const first = checkUrl(raw);
  if (!first) throw new PreviewError('url');
  const ctl = new AbortController();
  const timer = setTimeout(
    () => ctl.abort(),
    deps.timeoutMs ?? PREVIEW_TIMEOUT_MS,
  );
  try {
    let u = first;
    for (let hop = 0; ; hop++) {
      const host = hostOf(u);
      let addrs: Address[];
      if (isIP(host)) addrs = [{ address: host, family: isIP(host) as 4 | 6 }];
      else {
        try {
          addrs = await resolve(host);
        } catch {
          throw new PreviewError('dns');
        }
      }
      if (!addrs.length) throw new PreviewError('dns');
      // every address the name has must be public (no picking the public one of a mixed answer)
      if (!addrs.every((a) => allowIp(a.address)))
        throw new PreviewError('blocked_ip');
      let ans: Answer;
      try {
        ans = await request(u, addrs[0], ctl.signal);
      } catch {
        throw new PreviewError(ctl.signal.aborted ? 'timeout' : 'network');
      }
      if (ans.status >= 300 && ans.status < 400) {
        ans.destroy();
        const loc = header(ans.headers, 'location');
        if (hop >= PREVIEW_REDIRECTS_MAX || !loc)
          throw new PreviewError('redirects');
        let next: URL | null = null;
        try {
          next = checkUrl(new URL(loc, u).toString());
        } catch {
          next = null;
        }
        if (!next) throw new PreviewError('url');
        u = next;
        continue;
      }
      if (ans.status < 200 || ans.status >= 300) {
        ans.destroy();
        throw new PreviewError('status');
      }
      const type = header(ans.headers, 'content-type').toLowerCase();
      if (!/^(text\/html|application\/xhtml\+xml)\b/.test(type)) {
        ans.destroy();
        throw new PreviewError('type');
      }
      const enc = header(ans.headers, 'content-encoding').toLowerCase().trim();
      if (enc && enc !== 'identity') {
        ans.destroy();
        throw new PreviewError('encoding');
      }
      const html = await readHead(ans, charsetOf(type), ctl.signal);
      const preview = parsePreview(html, first);
      if (!preview) throw new PreviewError('no_meta');
      return preview;
    }
  } finally {
    clearTimeout(timer);
  }
}

function charsetOf(contentType: string): string {
  const m = /charset=["']?([\w.:-]+)/i.exec(contentType);
  return m ? m[1].toLowerCase() : 'utf-8';
}

async function readHead(
  ans: Answer,
  charset: string,
  signal: AbortSignal,
): Promise<string> {
  const parts: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of ans.body) {
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const room = PREVIEW_BODY_MAX - size;
      parts.push(room < b.length ? b.subarray(0, room) : b);
      size += Math.min(room, b.length);
      if (size >= PREVIEW_BODY_MAX || /<\/head\s*>/i.test(b.toString('latin1')))
        break;
    }
  } catch {
    if (signal.aborted) throw new PreviewError('timeout');
    throw new PreviewError('network');
  } finally {
    ans.destroy();
  }
  const buf = Buffer.concat(parts);
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(charset);
  } catch {
    decoder = new TextDecoder('utf-8');
  }
  return decoder.decode(buf);
}

const NAMED: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  '#39': "'",
};

function decodeEntities(s: string): string {
  return s.replace(
    /&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8}|#39);/gi,
    (all, e: string) => {
      const k = e.toLowerCase();
      if (NAMED[k] !== undefined) return NAMED[k];
      if (k.startsWith('#')) {
        const n =
          k[1] === 'x' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
        if (n > 0 && n <= 0x10ffff && (n < 0xd800 || n > 0xdfff))
          return String.fromCodePoint(n);
        return '';
      }
      return all;
    },
  );
}

// control characters, zero-width and bidi overrides (a title must not reorder or hide the text around it)
const INVISIBLE = new RegExp(
  // eslint-disable-next-line no-control-regex
  '[\\u0000-\\u001f\\u007f-\\u009f\\u200b-\\u200f\\u202a-\\u202e\\u2066-\\u2069]',
  'g',
);

/**
 * sec P3 #1: the same result as replace(/<[^>]*>/g, ' ') in one linear pass. That regex backtracks from every '<'
 * when no '>' follows (n²/2 steps on a 256 KB head of '<'), and parsing is synchronous: it would block the event loop.
 */
export function stripTags(s: string): string {
  let out = '';
  let i = 0;
  for (;;) {
    const lt = s.indexOf('<', i);
    if (lt < 0) return out + s.slice(i);
    const gt = s.indexOf('>', lt + 1);
    // no '>' after this '<' means none after any later '<' either: the rest is text, as the regex leaves it
    if (gt < 0) return out + s.slice(i);
    out += s.slice(i, lt) + ' ';
    i = gt + 1;
  }
}

/** A raw value longer than this many times its cap is cut first (the shown text is capped anyway). */
const RAW_FACTOR = 16;

/** Plain text only: entities decoded, any tag and control character dropped, spaces collapsed, length capped. */
export function cleanText(raw: string | undefined, max: number): string | null {
  if (!raw) return null;
  const text = stripTags(
    decodeEntities(stripTags(raw.slice(0, max * RAW_FACTOR))),
  )
    .replace(INVISIBLE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return null;
  const cps = Array.from(text);
  return cps.length > max ? cps.slice(0, max - 1).join('') + '…' : text;
}

/** One meta tag longer than this is skipped (a preview value is short). */
export const META_TAG_MAX = 16 * 1024;

/**
 * sec P3 #1: the <meta …> tags of a head in one linear pass (quotes may hold '>'). A tag with no end or an unclosed
 * quote ends the scan: the rest of the head is malformed, and re-trying from each later '<meta' was quadratic.
 */
export function metaTags(head: string): string[] {
  const out: string[] = [];
  const open = /<meta\b/gi;
  let m: RegExpExecArray | null;
  while ((m = open.exec(head))) {
    let i = m.index + 5;
    let end = -1;
    while (i < head.length) {
      const c = head[i];
      if (c === '>') {
        end = i;
        break;
      }
      if (c === '"' || c === "'") {
        const close = head.indexOf(c, i + 1);
        if (close < 0) return out;
        i = close + 1;
      } else i++;
    }
    if (end < 0) return out;
    if (end + 1 - m.index <= META_TAG_MAX)
      out.push(head.slice(m.index, end + 1));
    open.lastIndex = end + 1;
  }
  return out;
}

/** sec P3 #1: the first <title>…</title> text, linear (the old lazy regex was retried from every '<title'). */
export function titleText(head: string): string | undefined {
  const open = /<title\b/i.exec(head);
  if (!open) return undefined;
  const gt = head.indexOf('>', open.index + 6);
  if (gt < 0) return undefined;
  const close = /<\/title\s*>/gi;
  close.lastIndex = gt + 1;
  const c = close.exec(head);
  return c ? head.slice(gt + 1, c.index) : undefined;
}

/** Read the preview from an HTML head: <title> and meta og:/twitter:/description, nothing else. */
export function parsePreview(html: string, url: URL): LinkPreview | null {
  const end = html.search(/<\/head\s*>/i);
  const head = (end >= 0 ? html.slice(0, end) : html)
    .replace(/<script\b[\s\S]*?(<\/script\s*>|$)/gi, ' ')
    .replace(/<style\b[\s\S]*?(<\/style\s*>|$)/gi, ' ')
    .replace(/<noscript\b[\s\S]*?(<\/noscript\s*>|$)/gi, ' ')
    .replace(/<!--[\s\S]*?(-->|$)/g, ' ');
  const meta = new Map<string, string>();
  for (const tag of metaTags(head)) {
    const attrs = new Map<string, string>();
    // sec P3 #1: a name starts only where no name character precedes (else every suffix of a long run is retried)
    for (const m of tag.matchAll(
      /(?<![a-zA-Z_:-])([a-zA-Z_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g,
    ))
      attrs.set(m[1].toLowerCase(), m[2] ?? m[3] ?? m[4] ?? '');
    const key = (
      attrs.get('property') ??
      attrs.get('name') ??
      ''
    ).toLowerCase();
    const content = attrs.get('content');
    if (key && content !== undefined && !meta.has(key)) meta.set(key, content);
  }
  const titleTag = titleText(head);
  const title = cleanText(
    meta.get('og:title') ?? meta.get('twitter:title') ?? titleTag,
    PREVIEW_TITLE_MAX,
  );
  const description = cleanText(
    meta.get('og:description') ??
      meta.get('twitter:description') ??
      meta.get('description'),
    PREVIEW_DESCRIPTION_MAX,
  );
  if (!title && !description) return null;
  return {
    url: url.toString(),
    site_name:
      cleanText(meta.get('og:site_name'), PREVIEW_SITE_MAX) ??
      hostOf(url).replace(/^www\./, ''),
    title,
    description,
  };
}
