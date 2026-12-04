import {
  BadRequestException,
  GatewayTimeoutException,
  HttpException,
  HttpStatus,
  NotFoundException,
} from '@nestjs/common';
import { hkdfSync } from 'node:crypto';
import { PrismaService } from '../../core/services/prisma/prisma.service';
import {
  SettingService,
  notConfigured,
} from '../../core/services/setting/setting.service';
import { chatRateLimiter } from '../../common/services/rate-limit/rate-limit';
import { generateHash } from '../../common/utils/generate-hash.util';
import {
  chatPublicUrl,
  signFileTicket,
  verifyFileTicket,
} from '../../common/utils/file-ticket.util';
import {
  GIF_ID_RE,
  GIF_KEY_RE,
  GIF_LIMIT_DEFAULT,
  GIF_LIMIT_MAX,
  GIF_POS_RE,
  GIF_PROVIDERS,
  GIF_PROVIDER_IMPLS,
  GIF_QUERY_MAX,
  GIF_RENDITIONS,
  GifProviderImpl,
  GifRendition,
  GifRequest,
  GifResultPage,
  blankHidden,
} from './gif.provider';
import { isSealedGifKey, openGifKey, sealGifKey } from './gif-key-seal';
import {
  type MessageKeyring,
  messageKeyring,
} from '../../common/utils/message-keyring';

/**
 * messages-telegram P3, T2 (CEO Yes T7 2026-12-05): GIF search through the chat server, so the app never holds the
 * provider key, the provider sees only search words from the chat server, and browsers load GIFs from chat itself.
 *
 * - CHAT_GIF_PROXY=on turns the routes on; anything else (the default) answers 404 as if they did not exist, so
 *   app 1.3.1 and every client that does not know them are unchanged.
 * - The provider and its key are chat settings (gif_provider, gif_api_key) written only by the trusted client
 *   (v1/server/gif-settings: the OMS Settings page the CEO types the key in). The key is never returned (only its
 *   last 4 characters), logged or put in an error, and never stored as plain text: it is sealed with AES-256-GCM
 *   under chat's keyring KEK (gif-key-seal.ts); with no keyring a key is refused (503 GIF_KEYRING_REQUIRED), and a
 *   row that is not sealed is never used. On with no key, or no CHAT_PUBLIC_URL to serve the media from = 503 GIF_NOT_CONFIGURED.
 * - Search: per-user rate limit (gif) before the cache, an in-memory LRU cache of provider pages (10 min, 500),
 *   a 5 s timeout, no redirects, a 1 MB answer cap.
 * - Media: <CHAT_PUBLIC_URL>/api/v1/gifs/m/<ticket>/<id>/<preview|full>. The ticket is the P1d file ticket made with
 *   its own derived key (a GIF ticket never opens a file and the other way round), so the route is no open proxy;
 *   per-viewer rate limit (gif_media), image/gif or image/webp only, 8 MB cap, one redirect to the provider's media
 *   host at most, a 64 MB in-memory cache (1 h). Nothing of the provider's answer but the bytes is passed on.
 * - Logs carry the provider, the status, the time and a count only: never the words, the key, the user or an IP.
 */
export const GIF_SETTING_PROVIDER = 'gif_provider';
export const GIF_SETTING_KEY = 'gif_api_key';

export const GIF_CACHE_TTL_MS = 10 * 60 * 1000;
export const GIF_CACHE_MAX = 500;
export const GIF_MEDIA_MAX = 8 * 1024 * 1024;
export const GIF_MEDIA_CACHE_BYTES = 64 * 1024 * 1024;
export const GIF_MEDIA_TTL_MS = 60 * 60 * 1000;
const SETTINGS_TTL_MS = 30 * 1000;
const TIMEOUT_MS = 5000;
const BODY_MAX = 1_000_000;
const MEDIA_TYPES = new Set(['image/gif', 'image/webp']);

export function gifProxyOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CHAT_GIF_PROXY?.trim().toLowerCase() === 'on';
}

export function gifTicketKey(serviceSecret: string): Buffer {
  if (!serviceSecret) throw new Error('no service secret for gif tickets');
  return Buffer.from(
    hkdfSync('sha256', serviceSecret, 'moi-chat', 'chat-gif-ticket-v1', 32),
  );
}

export type GifFetchResponse = {
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
};
export type GifFetch = (
  url: string,
  init: {
    method: 'GET';
    headers: Record<string, string>;
    redirect: 'error' | 'manual';
    signal: AbortSignal;
  },
) => Promise<GifFetchResponse>;

export type GifSearchInput = { q?: unknown; limit?: unknown; pos?: unknown };
export type GifSettingsInput = {
  provider?: unknown;
  api_key?: unknown;
  clear_key?: unknown;
};
export type GifSettingsStatus = {
  provider: string | null;
  configured: boolean;
  enabled: boolean;
  /** the stored key's last 4 characters, so the CEO can tell which key is set; never more */
  key_last4: string | null;
};
export type GifItem = {
  id: string;
  title: string;
  width: number;
  height: number;
  preview_url: string;
  url: string;
};
export type GifPage = {
  provider: string;
  items: GifItem[];
  next: string | null;
};
export type GifMedia = {
  status: 200;
  headers: Record<string, string>;
  body: Buffer;
};

const bad = (message: string) =>
  new BadRequestException({
    statusCode: 400,
    code: 'GIF_BAD_REQUEST',
    message,
  });

const providerError = () =>
  new HttpException(
    {
      statusCode: HttpStatus.BAD_GATEWAY,
      code: 'GIF_PROVIDER_ERROR',
      message:
        'GIF search is not available right now!||ការស្វែងរក GIF មិនអាចប្រើបានពេលនេះទេ!',
    },
    HttpStatus.BAD_GATEWAY,
  );

const notSetUp = () =>
  notConfigured(
    'GIF_NOT_CONFIGURED',
    'GIF search is not set up on this server!||ការស្វែងរក GIF មិនទាន់បានកំណត់នៅលើម៉ាស៊ីនមេនេះទេ!',
  );

/** The search words as sent: control and invisible characters out, spaces collapsed, 1..50 characters. */
export function cleanGifQuery(raw: unknown): string {
  if (typeof raw !== 'string')
    throw bad('Type words to search!||សូមវាយពាក្យដើម្បីស្វែងរក!');
  const q = blankHidden(raw).replace(/\s+/g, ' ').trim();
  if (!q) throw bad('Type words to search!||សូមវាយពាក្យដើម្បីស្វែងរក!');
  if ([...q].length > GIF_QUERY_MAX)
    throw bad(
      `Search words are too long (max ${GIF_QUERY_MAX})!||ពាក្យស្វែងរកវែងពេក (អតិបរមា ${GIF_QUERY_MAX})!`,
    );
  return q;
}

/** Made by GifModule's factory (the fetcher, clock, log and env are for tests). */
export class GifService {
  private readonly cache = new Map<
    string,
    { at: number; page: GifResultPage }
  >();
  private readonly media = new Map<
    string,
    { at: number; type: string; body: Buffer }
  >();
  private mediaBytes = 0;
  private settings: {
    at: number;
    provider: GifProviderImpl | null;
    key: string | null;
  } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly settingService: SettingService,
    private readonly fetcher: GifFetch = fetch,
    private readonly now: () => number = Date.now,
    private readonly log: (line: string) => void = (l) => console.log(l),
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly keyring: () => MessageKeyring | null = () =>
      messageKeyring(),
  ) {}

  async search(userId: string, input: GifSearchInput): Promise<GifPage> {
    if (!gifProxyOn(this.env)) throw new NotFoundException();
    return this.page(userId, cleanGifQuery(input.q), input);
  }

  /** T2 web: the provider's trending GIFs (G-rated) for the picker before anything is typed. Same limits as search. */
  async trending(
    userId: string,
    input: Omit<GifSearchInput, 'q'>,
  ): Promise<GifPage> {
    if (!gifProxyOn(this.env)) throw new NotFoundException();
    return this.page(userId, null, input);
  }

  /**
   * T2 web: whether the picker may show its GIF tab (flag on, a provider with a readable key, a public media URL).
   * Flag off = 404 like every GIF route. Nothing about the key but whether there is one.
   */
  async status(): Promise<{ enabled: boolean }> {
    if (!gifProxyOn(this.env)) throw new NotFoundException();
    const { provider, key } = await this.readSettings();
    return { enabled: !!provider && !!key && !!chatPublicUrl(this.env) };
  }

  /** One page of search (q) or trending (q null): rate limit, settings, cache, then chat's own media URLs. */
  private async page(
    userId: string,
    q: string | null,
    input: Omit<GifSearchInput, 'q'>,
  ): Promise<GifPage> {
    const limit = this.limitOf(input.limit);
    const pos = this.posOf(input.pos);

    chatRateLimiter.assert('gif', userId);

    const { provider, key } = await this.readSettings();
    const pub = chatPublicUrl(this.env);
    if (!provider || !key || !pub) throw notSetUp();
    if (pos && !provider.checkPos(pos))
      throw bad('Bad page!||ទំព័រមិនត្រឹមត្រូវ!');

    // trending has no words; search words are never empty (cleanGifQuery), so the two never share an entry
    const cacheKey = `${provider.name}\n${q === null ? '' : q.toLowerCase()}\n${limit}\n${pos ?? ''}`;
    let page: GifResultPage;
    const hit = this.cache.get(cacheKey);
    if (hit && this.now() - hit.at < GIF_CACHE_TTL_MS) {
      this.cache.delete(cacheKey);
      this.cache.set(cacheKey, hit);
      page = hit.page;
    } else {
      if (hit) this.cache.delete(cacheKey);
      page = await this.callSearch(
        provider,
        q === null
          ? provider.trendingRequest(key, limit, pos)
          : provider.searchRequest(key, q, limit, pos),
        limit,
        pos,
      );
      this.cache.set(cacheKey, { at: this.now(), page });
      while (this.cache.size > GIF_CACHE_MAX)
        this.cache.delete(this.cache.keys().next().value as string);
    }

    const ticket = signFileTicket(
      gifTicketKey(await this.settingService.getSecret()),
      userId,
      Math.floor(this.now() / 1000),
    );
    const base = `${pub}/api/v1/gifs/m/${ticket}`;
    return {
      provider: provider.name,
      items: page.items.map((h) => ({
        ...h,
        preview_url: `${base}/${h.id}/preview`,
        url: `${base}/${h.id}/full`,
      })),
      next: page.next,
    };
  }

  private async callSearch(
    provider: GifProviderImpl,
    req: GifRequest,
    limit: number,
    pos: string | null,
  ) {
    const t0 = this.now();
    const line = (status: number | string, items = 0) =>
      this.log(
        JSON.stringify({
          event: 'chat.gif.search',
          provider: provider.name,
          status,
          ms: this.now() - t0,
          items,
        }),
      );
    const res = await this.send(req.url, req.headers, 'error', (s) => line(s));
    if (res.status !== 200) {
      line(res.status);
      throw providerError();
    }
    const declared = Number(res.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > BODY_MAX) {
      line('too_big');
      throw providerError();
    }
    let body: unknown;
    try {
      const raw = await res.text();
      if (raw.length > BODY_MAX) throw new Error('too big');
      body = JSON.parse(raw);
    } catch {
      line('bad_body');
      throw providerError();
    }
    const page = provider.parse(body, limit, pos);
    line(200, page.items.length);
    return page;
  }

  /** One provider call: a timeout, the given headers only; errors carry no URL (it holds the key). */
  private async send(
    url: string,
    headers: Record<string, string>,
    redirect: 'error' | 'manual',
    onFail: (status: string) => void,
  ): Promise<GifFetchResponse> {
    try {
      return await this.fetcher(url, {
        method: 'GET',
        headers,
        redirect,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (e) {
      const timeout = (e as { name?: string })?.name === 'TimeoutError';
      onFail(timeout ? 'timeout' : 'network');
      if (timeout)
        throw new GatewayTimeoutException({
          statusCode: 504,
          code: 'GIF_PROVIDER_TIMEOUT',
          message:
            'GIF search took too long. Try again!||ការស្វែងរក GIF យូរពេក។ សូមព្យាយាមម្តងទៀត!',
        });
      throw providerError();
    }
  }

  /** GET v1/gifs/m/:ticket/:id/:rendition: the GIF bytes from the provider's media host, for a ticket's viewer. */
  async openMedia(
    ticket: string,
    id: string,
    rendition: string,
  ): Promise<GifMedia> {
    if (!gifProxyOn(this.env)) throw new NotFoundException();
    if (
      !GIF_ID_RE.test(id ?? '') ||
      !(GIF_RENDITIONS as readonly string[]).includes(rendition)
    )
      throw new NotFoundException();
    const viewer = verifyFileTicket(
      gifTicketKey(await this.settingService.getSecret()),
      ticket,
      Math.floor(this.now() / 1000),
    );
    if (!viewer) throw new NotFoundException();
    chatRateLimiter.assert('gif_media', viewer);

    const { provider } = await this.readSettings();
    if (!provider) throw notSetUp();
    const cacheKey = `${provider.name}\n${id}\n${rendition}`;
    const hit = this.media.get(cacheKey);
    if (hit && this.now() - hit.at < GIF_MEDIA_TTL_MS) {
      this.media.delete(cacheKey);
      this.media.set(cacheKey, hit);
      return this.mediaAnswer(hit.type, hit.body);
    }
    if (hit) this.dropMedia(cacheKey);

    const t0 = this.now();
    const line = (status: number | string, bytes = 0) =>
      this.log(
        JSON.stringify({
          event: 'chat.gif.media',
          provider: provider.name,
          status,
          ms: this.now() - t0,
          bytes,
        }),
      );
    const headers = { accept: 'image/webp,image/gif' };
    let res = await this.send(
      provider.mediaUrl(id, rendition as GifRendition),
      headers,
      'manual',
      (s) => line(s),
    );
    if (res.status >= 300 && res.status < 400) {
      let next: URL | null = null;
      try {
        next = new URL(res.headers.get('location') ?? '');
      } catch {
        next = null;
      }
      if (
        !next ||
        next.protocol !== 'https:' ||
        next.username ||
        next.port ||
        !provider.isMediaHost(next.hostname)
      ) {
        line('bad_redirect');
        throw providerError();
      }
      res = await this.send(
        `https://${next.hostname}${next.pathname}`,
        headers,
        'error',
        (s) => line(s),
      );
    }
    if (res.status !== 200) {
      line(res.status);
      throw res.status === 404 ? new NotFoundException() : providerError();
    }
    const type = (res.headers.get('content-type') ?? '')
      .split(';')[0]
      .trim()
      .toLowerCase();
    const declared = Number(res.headers.get('content-length'));
    if (
      !MEDIA_TYPES.has(type) ||
      (Number.isFinite(declared) && declared > GIF_MEDIA_MAX)
    ) {
      line(MEDIA_TYPES.has(type) ? 'too_big' : 'bad_type');
      throw providerError();
    }
    const body = Buffer.from(await res.arrayBuffer());
    if (body.length > GIF_MEDIA_MAX) {
      line('too_big');
      throw providerError();
    }
    line(200, body.length);
    this.media.set(cacheKey, { at: this.now(), type, body });
    this.mediaBytes += body.length;
    while (this.mediaBytes > GIF_MEDIA_CACHE_BYTES && this.media.size)
      this.dropMedia(this.media.keys().next().value as string);
    return this.mediaAnswer(type, body);
  }

  private dropMedia(key: string): void {
    const m = this.media.get(key);
    if (m) this.mediaBytes -= m.body.length;
    this.media.delete(key);
  }

  private mediaAnswer(type: string, body: Buffer): GifMedia {
    return {
      status: 200,
      headers: {
        'Content-Type': type,
        'Content-Length': String(body.length),
        'Cache-Control': 'private, max-age=3600',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'",
        'Cross-Origin-Resource-Policy': 'same-site',
      },
      body,
    };
  }

  private limitOf(raw: unknown): number {
    if (raw === undefined || raw === null || raw === '')
      return GIF_LIMIT_DEFAULT;
    const s =
      typeof raw === 'string' || typeof raw === 'number'
        ? String(raw).trim()
        : '';
    if (!/^\d{1,3}$/.test(s) || Number(s) < 1 || Number(s) > GIF_LIMIT_MAX)
      throw bad(`limit is 1..${GIF_LIMIT_MAX}!||limit គឺ 1..${GIF_LIMIT_MAX}!`);
    return Number(s);
  }

  private posOf(raw: unknown): string | null {
    if (raw === undefined || raw === null || raw === '') return null;
    if (typeof raw !== 'string' || !GIF_POS_RE.test(raw))
      throw bad('Bad page!||ទំព័រមិនត្រឹមត្រូវ!');
    return raw;
  }

  private async readSettings(): Promise<{
    provider: GifProviderImpl | null;
    key: string | null;
  }> {
    if (this.settings && this.now() - this.settings.at < SETTINGS_TTL_MS)
      return this.settings;
    const rows = await this.prisma.settings.findMany({
      where: { key: { in: [GIF_SETTING_PROVIDER, GIF_SETTING_KEY] } },
      select: { key: true, value: true },
    });
    const map = new Map(rows.map((r) => [r.key, r.value]));
    const p = map.get(GIF_SETTING_PROVIDER) ?? '';
    const k = map.get(GIF_SETTING_KEY);
    this.settings = {
      at: this.now(),
      provider: Object.prototype.hasOwnProperty.call(GIF_PROVIDER_IMPLS, p)
        ? GIF_PROVIDER_IMPLS[p]
        : null,
      key: k ? this.openStoredKey(k) : null,
    };
    return this.settings;
  }

  /** A sealed row that opens to a well-formed key; anything else (plain text, a lost key id, tampering) = null. */
  private openStoredKey(stored: string): string | null {
    if (!isSealedGifKey(stored)) {
      this.log(
        JSON.stringify({ event: 'chat.gif.key', problem: 'not_sealed' }),
      );
      return null;
    }
    try {
      const k = openGifKey(stored, this.keyring());
      return GIF_KEY_RE.test(k) ? k : null;
    } catch {
      this.log(
        JSON.stringify({ event: 'chat.gif.key', problem: 'unreadable' }),
      );
      return null;
    }
  }

  /** For the trusted client: which provider, whether a key is stored, whether the flag is on. Never the key. */
  async settingsStatus(): Promise<GifSettingsStatus> {
    this.settings = null;
    const { provider, key } = await this.readSettings();
    return {
      provider: provider?.name ?? null,
      configured: !!provider && !!key,
      enabled: gifProxyOn(this.env),
      key_last4: key ? key.slice(-4) : null,
    };
  }

  /** The trusted client stores the provider and (optionally) a new key, or clears the key. Never echoes the key. */
  async putSettings(input: GifSettingsInput): Promise<GifSettingsStatus> {
    const provider = input?.provider;
    if (typeof provider !== 'string' || !GIF_PROVIDERS.includes(provider))
      throw bad(
        `provider is ${GIF_PROVIDERS.join(' or ')}!||provider គឺ ${GIF_PROVIDERS.join(' ឬ ')}!`,
      );
    const clear = input.clear_key === true;
    const key = input.api_key;
    const hasKey = key !== undefined && key !== null && key !== '';
    if (hasKey && clear)
      throw bad(
        'Send api_key or clear_key, not both!||ផ្ញើ api_key ឬ clear_key មួយ!',
      );
    if (hasKey && (typeof key !== 'string' || !GIF_KEY_RE.test(key)))
      throw bad('The key has the wrong format!||សោមានទម្រង់មិនត្រឹមត្រូវ!');
    const kr = hasKey ? this.keyring() : null;
    if (hasKey && !kr)
      throw notConfigured(
        'GIF_KEYRING_REQUIRED',
        'Chat has no key file to seal the key with (CHAT_MESSAGE_KEYS_FILE)!||Chat មិនមានឯកសារសោសម្រាប់ចាក់សោ key ទេ (CHAT_MESSAGE_KEYS_FILE)!',
      );
    // sealed before anything is written, so a key is never stored as plain text
    const sealed =
      hasKey && kr && typeof key === 'string' ? sealGifKey(key, kr) : null;
    const upsert = (k: string, value: string, description: string) =>
      this.prisma.settings.upsert({
        where: { key: k },
        update: { value },
        create: { hash: generateHash(), key: k, value, description },
      });
    await upsert(GIF_SETTING_PROVIDER, provider, 'GIF search provider (P3 T2)');
    if (sealed)
      await upsert(
        GIF_SETTING_KEY,
        sealed,
        'GIF search provider key (P3 T2), set from OMS Settings',
      );
    if (clear)
      await this.prisma.settings.deleteMany({
        where: { key: GIF_SETTING_KEY },
      });
    this.cache.clear();
    this.log(
      JSON.stringify({
        event: 'chat.gif.settings',
        provider,
        key: clear ? 'cleared' : hasKey ? 'set' : 'kept',
      }),
    );
    return this.settingsStatus();
  }
}
