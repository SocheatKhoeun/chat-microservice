import { HttpException } from '@nestjs/common';
import {
  ChatRateLimiter,
  RATE_DEFAULTS,
  RATE_LIMITED_MESSAGE,
  rateConfig,
} from './rate-limit';

const refused = (fn: () => void) => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(HttpException);
    return e as HttpException;
  }
  throw new Error('expected a 429');
};

describe('P0 ChatRateLimiter', () => {
  it('lets the budget through, then answers 429 with code, bilingual text and retry_after', () => {
    let t = 1_000_000;
    const rl = new ChatRateLimiter(() => t, {});
    for (let i = 0; i < RATE_DEFAULTS.send.limit; i++) {
      rl.assert('send', 'u1');
      t += 10;
    }
    const e = refused(() => rl.assert('send', 'u1'));
    expect(e.getStatus()).toBe(429);
    expect(e.message).toBe(RATE_LIMITED_MESSAGE.send);
    expect(e.message).toContain('||');
    const body = e.getResponse() as Record<string, unknown>;
    expect(body).toMatchObject({ statusCode: 429, code: 'RATE_LIMITED' });
    // the first hit leaves the 10 s window 10 s - 200 ms later: 10 s rounded up
    expect(body.retry_after).toBe(10);
  });

  it('is per user and per action', () => {
    const rl = new ChatRateLimiter(() => 5, {});
    for (let i = 0; i < RATE_DEFAULTS.invite.limit; i++)
      rl.assert('invite', 'u1');
    expect(refused(() => rl.assert('invite', 'u1')).getStatus()).toBe(429);
    expect(() => rl.assert('invite', 'u2')).not.toThrow();
    expect(() => rl.assert('search', 'u1')).not.toThrow();
    expect(() => rl.assert('send', 'u1')).not.toThrow();
  });

  it('slides: a refused call does not count, and room comes back as old hits leave the window', () => {
    let t = 0;
    const rl = new ChatRateLimiter(() => t, {
      CHAT_RATE_SEARCH_LIMIT: '2',
      CHAT_RATE_SEARCH_WINDOW_S: '60',
    });
    rl.assert('search', 'u');
    t = 30_000;
    rl.assert('search', 'u');
    t = 40_000;
    expect(() => rl.assert('search', 'u')).toThrow(HttpException);
    expect(() => rl.assert('search', 'u')).toThrow(HttpException);
    t = 60_001; // the hit at 0 left; the one at 30 s stays
    rl.assert('search', 'u');
    expect(() => rl.assert('search', 'u')).toThrow(HttpException);
  });

  it('reads env overrides; anything but a positive integer falls back to the default', () => {
    expect(
      rateConfig('send', {
        CHAT_RATE_SEND_LIMIT: '5',
        CHAT_RATE_SEND_WINDOW_S: '2',
      }),
    ).toEqual({ limit: 5, windowMs: 2000 });
    for (const bad of ['0', '-1', '1.5', 'abc', '', '1e3', ' '])
      expect(rateConfig('send', { CHAT_RATE_SEND_LIMIT: bad }).limit).toBe(
        RATE_DEFAULTS.send.limit,
      );
    expect(rateConfig('invite', {})).toEqual({ limit: 10, windowMs: 60_000 });
    expect(rateConfig('search', {})).toEqual({ limit: 40, windowMs: 60_000 });
    expect(rateConfig('gallery', {})).toEqual({ limit: 40, windowMs: 60_000 });
  });

  it('sweep drops users whose hits all left the longest window (memory stays bounded)', () => {
    let t = 0;
    const rl = new ChatRateLimiter(() => t, {});
    for (let i = 0; i < 50; i++) rl.assert('send', `u${i}`);
    rl.assert('invite', 'late');
    expect(rl.size).toBe(51);
    t = 59_000;
    rl.sweep();
    expect(rl.size).toBe(51); // invite and search windows are 60 s
    t = 60_001;
    rl.sweep();
    expect(rl.size).toBe(0);
  });
});
