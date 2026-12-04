import { HttpException, HttpStatus } from '@nestjs/common';

/**
 * messages-telegram-p0 (CEO Yes D1-D5, 2026-11-30): per-user rate limits on the chat actions that cost the most or
 * can be used to spam people. One sliding window per (action, user), in memory: chat runs as one node today; a shared
 * store (Redis) comes with a second node (study P3).
 *
 * The send path is shared by REST POST v1/conversations/:hash and the socket `message:send`, so one budget covers
 * both. A refused call gets 429 (REST) or `{ success: false, message }` (socket ack) with the same bilingual text.
 *
 * Env overrides per action: CHAT_RATE_<ACTION>_LIMIT (calls) and CHAT_RATE_<ACTION>_WINDOW_S (seconds);
 * a value that is not a positive integer falls back to the default.
 */
export const RATE_DEFAULTS = {
  send: { limit: 20, windowS: 10 },
  // each call decrypts at most SEARCH_SCAN_MAX rows; 40 lets a user switch the type chips while typing (G 2026-12-05)
  search: { limit: 40, windowS: 60 },
  // the shared-media Links tab (decrypts to find links): its own budget, so browsing tabs never blocks a search
  gallery: { limit: 40, windowS: 60 },
  invite: { limit: 10, windowS: 60 },
  // P2 Saved/Drafts writes (a draft is saved while typing, debounced by the client)
  personal: { limit: 60, windowS: 60 },
  // calls C0 (study G4): starting a call rings people, so it is tight; signalling (ring/answer/ICE/media state)
  // is chatty during setup (dozens of ICE candidates per peer) but bounded
  call_invite: { limit: 5, windowS: 60 },
  call_signal: { limit: 300, windowS: 60 },
  // P3 T2 GIF search proxy: every search that misses the cache costs a provider call on the CEO's key
  gif: { limit: 30, windowS: 60 },
  // its media route: a picker page shows up to 50 previews, so a few pages a minute fit
  gif_media: { limit: 600, windowS: 60 },
  // P3e link preview lookups from the composer (a miss costs a fetch of another site)
  link_preview: { limit: 30, windowS: 60 },
  // P3h clear history / delete chat (each hides every message of the chat for one or two people)
  clear: { limit: 10, windowS: 60 },
  // sec P3 #8: each reaction add/remove is broadcast to every member (a tap-happy user stays far below)
  react: { limit: 60, windowS: 60 },
  // T3 stickers: sends (on top of the send budget), the picker list, and pack management (uploads, edits)
  sticker: { limit: 20, windowS: 60 },
  sticker_list: { limit: 60, windowS: 60 },
  sticker_admin: { limit: 30, windowS: 60 },
} as const;

export type RateAction = keyof typeof RATE_DEFAULTS;

export const RATE_LIMITED_MESSAGE: Record<RateAction, string> = {
  send: 'You are sending messages too fast. Please wait a moment!||អ្នកផ្ញើសារលឿនពេក។ សូមរង់ចាំបន្តិច!',
  search:
    'Too many searches. Please wait a moment!||ស្វែងរកច្រើនដងពេក។ សូមរង់ចាំបន្តិច!',
  gallery:
    'Too many media pages loaded. Please wait a moment!||ផ្ទុកឯកសារមេឌៀច្រើនដងពេក។ សូមរង់ចាំបន្តិច!',
  personal:
    'Too many changes. Please wait a moment!||ផ្លាស់ប្ដូរច្រើនដងពេក។ សូមរង់ចាំបន្តិច!',
  invite:
    'Too many members added. Please wait a moment!||បន្ថែមសមាជិកច្រើនដងពេក។ សូមរង់ចាំបន្តិច!',
  call_invite:
    'Too many calls started. Please wait a moment!||ចាប់ផ្ដើមការហៅច្រើនដងពេក។ សូមរង់ចាំបន្តិច!',
  call_signal:
    'Too many call updates. Please wait a moment!||ការហៅផ្ញើទិន្នន័យច្រើនពេក។ សូមរង់ចាំបន្តិច!',
  gif: 'Too many GIF searches. Please wait a moment!||ស្វែងរក GIF ច្រើនដងពេក។ សូមរង់ចាំបន្តិច!',
  gif_media:
    'Too many GIFs loaded. Please wait a moment!||ផ្ទុក GIF ច្រើនពេក។ សូមរង់ចាំបន្តិច!',
  link_preview:
    'Too many link previews. Please wait a moment!||មើលតំណជាមុនច្រើនដងពេក។ សូមរង់ចាំបន្តិច!',
  clear:
    'Too many chats cleared. Please wait a moment!||សម្អាតការជជែកច្រើនដងពេក។ សូមរង់ចាំបន្តិច!',
  react:
    'Too many reactions. Please wait a moment!||ប្រតិកម្មច្រើនដងពេក។ សូមរង់ចាំបន្តិច!',
  sticker:
    'Too many stickers. Please wait a moment!||ផ្ញើស្ទីគ័រច្រើនពេក។ សូមរង់ចាំបន្តិច!',
  sticker_list:
    'Too many sticker loads. Please wait a moment!||ផ្ទុកស្ទីគ័រច្រើនដងពេក។ សូមរង់ចាំបន្តិច!',
  sticker_admin:
    'Too many sticker changes. Please wait a moment!||ផ្លាស់ប្ដូរស្ទីគ័រច្រើនដងពេក។ សូមរង់ចាំបន្តិច!',
};

const positiveInt = (raw: string | undefined, fallback: number): number => {
  if (raw === undefined || !/^\d{1,9}$/.test(raw.trim())) return fallback;
  const n = Number(raw.trim());
  return n > 0 ? n : fallback;
};

export function rateConfig(
  action: RateAction,
  env: NodeJS.ProcessEnv = process.env,
): { limit: number; windowMs: number } {
  const d = RATE_DEFAULTS[action];
  const key = `CHAT_RATE_${action.toUpperCase()}`;
  return {
    limit: positiveInt(env[`${key}_LIMIT`], d.limit),
    windowMs: positiveInt(env[`${key}_WINDOW_S`], d.windowS) * 1000,
  };
}

/** Keys kept before expired windows are swept (bounds memory when many users act once). */
const SWEEP_AT = 10_000;

export class ChatRateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {}

  /** Counts one call; throws 429 when the user already used the action's budget in the current window. */
  assert(action: RateAction, userId: string): void {
    const { limit, windowMs } = rateConfig(action, this.env);
    const t = this.now();
    const key = `${action}:${userId}`;
    const recent = (this.hits.get(key) ?? []).filter((x) => x > t - windowMs);

    if (recent.length >= limit) {
      this.hits.set(key, recent);
      const retryAfter = Math.max(
        1,
        Math.ceil((recent[0] + windowMs - t) / 1000),
      );
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          code: 'RATE_LIMITED',
          message: RATE_LIMITED_MESSAGE[action],
          retry_after: retryAfter,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    recent.push(t);
    this.hits.set(key, recent);
    if (this.hits.size > SWEEP_AT) this.sweep(t);
  }

  /** Drops keys whose newest hit is older than every action's window. */
  sweep(t = this.now()): void {
    const maxWindow = Math.max(
      ...(Object.keys(RATE_DEFAULTS) as RateAction[]).map(
        (a) => rateConfig(a, this.env).windowMs,
      ),
    );
    for (const [key, list] of this.hits)
      if (!list.length || list[list.length - 1] <= t - maxWindow)
        this.hits.delete(key);
  }

  get size(): number {
    return this.hits.size;
  }

  reset(): void {
    this.hits.clear();
  }
}

/** The process-wide limiter (one chat node). */
export const chatRateLimiter = new ChatRateLimiter();
