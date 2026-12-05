/**
 * messages-telegram P3, T2 (CEO Yes T7 2026-12-05): the GIF search proxy's provider layer. Pure functions behind a
 * small interface, so another provider can be added without touching the service or the routes.
 *
 * Giphy is the only provider: Tenor's API closed to third parties on 2026-06-30 (no new keys since 2026-01-13).
 *
 * Privacy rules (study T2):
 * - only the search words go out, with the key, a page size, a page offset and the strictest rating; never a user
 *   id, an IP, a cookie, an Authorization header or any header of the user's request;
 * - the provider's answer is reduced to ids, titles and sizes. Its URLs are never passed on: the app gets chat's own
 *   media URLs (gif.media.ts), and chat builds the provider media URL itself from the id and a fixed rendition, so
 *   browsers never call the provider and no key or analytics id the provider puts in a URL reaches them.
 */

export type GifHit = {
  id: string;
  title: string;
  width: number;
  height: number;
};
export type GifResultPage = { items: GifHit[]; next: string | null };
/** The outbound call: URL and headers, nothing else. */
export type GifRequest = { url: string; headers: Record<string, string> };

/** The sizes the app may ask chat for: the picker's preview and the GIF sent in a message. */
export const GIF_RENDITIONS = ['preview', 'full'] as const;
export type GifRendition = (typeof GIF_RENDITIONS)[number];

export interface GifProviderImpl {
  readonly name: string;
  searchRequest(
    key: string,
    q: string,
    limit: number,
    pos: string | null,
  ): GifRequest;
  /** T2 web: what the picker shows before anything is typed (same rating, same page shape, no words at all) */
  trendingRequest(key: string, limit: number, pos: string | null): GifRequest;
  parse(body: unknown, limit: number, pos: string | null): GifResultPage;
  /** null when this provider's page cursor is not valid */
  checkPos(pos: string): boolean;
  /** the provider's own https media URL for one GIF id and size (built here, never taken from an answer) */
  mediaUrl(id: string, rendition: GifRendition): string;
  /** a redirect target chat may follow for media */
  isMediaHost(host: string): boolean;
}

export const GIF_QUERY_MAX = 50;
export const GIF_LIMIT_MAX = 50;
export const GIF_LIMIT_DEFAULT = 24;
export const GIF_POS_RE = /^[A-Za-z0-9._~-]{1,64}$/;
export const GIF_KEY_RE = /^[A-Za-z0-9_-]{16,128}$/;
export const GIF_ID_RE = /^[A-Za-z0-9]{4,40}$/;

/** The only header sent; the user's own request headers are never copied. */
export const GIF_OUT_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  accept: 'application/json',
});

const dim = (v: unknown): number => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 && n <= 10_000 ? n : 0;
};
/** C0 controls, DEL, zero-width marks, bidi embeddings/isolates and the BOM, each as one space. */
const isHidden = (c: number): boolean =>
  c < 0x20 ||
  c === 0x7f ||
  (c >= 0x200b && c <= 0x200f) ||
  (c >= 0x202a && c <= 0x202e) ||
  (c >= 0x2066 && c <= 0x2069) ||
  c === 0xfeff;
export const blankHidden = (s: string): string =>
  Array.from(s, (ch) => (isHidden(ch.codePointAt(0) ?? 0) ? ' ' : ch)).join('');

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {};

const text = (v: unknown, max: number): string =>
  typeof v === 'string' ? blankHidden(v).trim().slice(0, max) : '';

const GIPHY_SEARCH = 'https://api.giphy.com/v1/gifs/search';
const GIPHY_TRENDING = 'https://api.giphy.com/v1/gifs/trending';
/** Giphy search stops at offset 4999. */
const GIPHY_OFFSET_MAX = 4999;

export const giphy: GifProviderImpl = {
  name: 'giphy',
  searchRequest(key, q, limit, pos) {
    const u = new URL(GIPHY_SEARCH);
    u.searchParams.set('api_key', key);
    u.searchParams.set('q', q);
    u.searchParams.set('limit', String(limit));
    if (pos) u.searchParams.set('offset', pos);
    // strictest rating
    u.searchParams.set('rating', 'g');
    return { url: u.toString(), headers: { ...GIF_OUT_HEADERS } };
  },
  trendingRequest(key, limit, pos) {
    const u = new URL(GIPHY_TRENDING);
    u.searchParams.set('api_key', key);
    u.searchParams.set('limit', String(limit));
    if (pos) u.searchParams.set('offset', pos);
    u.searchParams.set('rating', 'g');
    return { url: u.toString(), headers: { ...GIF_OUT_HEADERS } };
  },
  parse(body, limit, pos) {
    const b = obj(body);
    const items: GifHit[] = [];
    for (const raw of Array.isArray(b.data) ? (b.data as unknown[]) : []) {
      const r = obj(raw);
      const id = typeof r.id === 'string' && GIF_ID_RE.test(r.id) ? r.id : null;
      // G-rated only, even if the provider ever answers with more
      if (!id || (r.rating !== undefined && r.rating !== 'g')) continue;
      const full = obj(obj(r.images).fixed_height);
      items.push({
        id,
        title: text(r.title, 120),
        width: dim(full.width),
        height: dim(full.height),
      });
    }
    const p = obj(b.pagination);
    const offset = Number(pos ?? 0) || 0;
    const count = Number(p.count);
    const total = Number(p.total_count);
    const after = offset + (Number.isFinite(count) ? count : 0);
    const next =
      Number.isFinite(total) &&
      count > 0 &&
      after < total &&
      after <= GIPHY_OFFSET_MAX
        ? String(after)
        : null;
    return { items: items.slice(0, limit), next };
  },
  checkPos: (pos) => /^\d{1,4}$/.test(pos) && Number(pos) <= GIPHY_OFFSET_MAX,
  mediaUrl: (id, rendition) =>
    // fixed_width_small (100 px wide) for the picker, fixed_height (200 px high) for the message
    `https://i.giphy.com/media/${id}/${rendition === 'preview' ? '100w' : '200'}.gif`,
  isMediaHost: (host) => /^(media\d?|i)\.giphy\.com$/.test(host),
};

export const GIF_PROVIDER_IMPLS: Readonly<Record<string, GifProviderImpl>> =
  Object.freeze({ giphy });
export const GIF_PROVIDERS = Object.keys(GIF_PROVIDER_IMPLS);
