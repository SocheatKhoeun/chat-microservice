import { JwtService } from '@nestjs/jwt';
import {
  CHAT_TOKEN_AUDIENCE,
  CHAT_TOKEN_ISSUER,
  signChatToken,
  tokenTtlSeconds,
  verifyChatToken,
} from './chat-token.util';

const jwt = new JwtService({});
const SECRET = 'test-secret-for-chat-tokens';
const SID = 'abcdefghijklmnopqrstuvwxyz012345';

describe('tokenTtlSeconds (P1b: 15 min cap)', () => {
  it('caps the settings value at 900 s by default', () => {
    expect(tokenTtlSeconds(86400, {})).toBe(900);
    expect(tokenTtlSeconds(300, {})).toBe(300);
  });
  it('CHAT_TOKEN_MAX_TTL_SEC changes the cap within 60..86400 only', () => {
    expect(tokenTtlSeconds(86400, { CHAT_TOKEN_MAX_TTL_SEC: '3600' })).toBe(
      3600,
    );
    expect(tokenTtlSeconds(86400, { CHAT_TOKEN_MAX_TTL_SEC: '5' })).toBe(900);
    expect(tokenTtlSeconds(86400, { CHAT_TOKEN_MAX_TTL_SEC: 'x' })).toBe(900);
  });
  it('a bad settings value is 0 (the caller refuses to sign)', () => {
    expect(tokenTtlSeconds(NaN, {})).toBe(0);
    expect(tokenTtlSeconds(-1, {})).toBe(0);
  });
});

describe('signChatToken / verifyChatToken (P1b: iss, aud, alg, exp)', () => {
  it('round-trips sub, client_id and sid, with iss/aud/exp set', async () => {
    const t = await signChatToken(
      jwt,
      { sub: 'u1', client_id: 3, sid: SID },
      SECRET,
      900,
    );
    const raw = jwt.decode<Record<string, unknown>>(t);
    expect(raw).toMatchObject({
      iss: CHAT_TOKEN_ISSUER,
      aud: CHAT_TOKEN_AUDIENCE,
    });
    expect(Number(raw.exp) - Number(raw.iat)).toBe(900);
    await expect(verifyChatToken(jwt, t, SECRET)).resolves.toEqual({
      sub: 'u1',
      client_id: 3,
      sid: SID,
    });
  });

  it('a token without sid still verifies (the socket check refuses it later)', async () => {
    const t = await signChatToken(jwt, { sub: 'u1', client_id: 3 }, SECRET, 60);
    await expect(verifyChatToken(jwt, t, SECRET)).resolves.toEqual({
      sub: 'u1',
      client_id: 3,
    });
  });

  it.each([
    [
      'no iss/aud (a token signed before P1b)',
      () =>
        jwt.signAsync(
          { sub: 'u1', client_id: 3 },
          { secret: SECRET, expiresIn: 60 },
        ),
    ],
    [
      'another issuer',
      () =>
        jwt.signAsync(
          { sub: 'u1', client_id: 3 },
          {
            secret: SECRET,
            expiresIn: 60,
            issuer: 'evil',
            audience: CHAT_TOKEN_AUDIENCE,
          },
        ),
    ],
    [
      'another audience',
      () =>
        jwt.signAsync(
          { sub: 'u1', client_id: 3 },
          {
            secret: SECRET,
            expiresIn: 60,
            issuer: CHAT_TOKEN_ISSUER,
            audience: 'oms-web',
          },
        ),
    ],
    [
      'no exp',
      () =>
        jwt.signAsync(
          { sub: 'u1', client_id: 3 },
          {
            secret: SECRET,
            issuer: CHAT_TOKEN_ISSUER,
            audience: CHAT_TOKEN_AUDIENCE,
          },
        ),
    ],
    [
      'expired',
      () =>
        jwt.signAsync(
          { sub: 'u1', client_id: 3, exp: Math.floor(Date.now() / 1000) - 10 },
          {
            secret: SECRET,
            issuer: CHAT_TOKEN_ISSUER,
            audience: CHAT_TOKEN_AUDIENCE,
          },
        ),
    ],
    [
      'HS512 instead of HS256',
      () =>
        jwt.signAsync(
          { sub: 'u1', client_id: 3 },
          {
            secret: SECRET,
            expiresIn: 60,
            issuer: CHAT_TOKEN_ISSUER,
            audience: CHAT_TOKEN_AUDIENCE,
            algorithm: 'HS512',
          },
        ),
    ],
    [
      'another secret',
      () => signChatToken(jwt, { sub: 'u1', client_id: 3 }, 'other-secret', 60),
    ],
    [
      'a string client_id',
      () =>
        jwt.signAsync(
          { sub: 'u1', client_id: '3' },
          {
            secret: SECRET,
            expiresIn: 60,
            issuer: CHAT_TOKEN_ISSUER,
            audience: CHAT_TOKEN_AUDIENCE,
          },
        ),
    ],
    [
      'a malformed sid',
      () =>
        jwt.signAsync(
          { sub: 'u1', client_id: 3, sid: 'short' },
          {
            secret: SECRET,
            expiresIn: 60,
            issuer: CHAT_TOKEN_ISSUER,
            audience: CHAT_TOKEN_AUDIENCE,
          },
        ),
    ],
  ])('refuses %s', async (_name, make) => {
    const t = await make();
    await expect(verifyChatToken(jwt, t, SECRET)).rejects.toThrow();
  });

  it('refuses alg none', async () => {
    const b = (o: object) =>
      Buffer.from(JSON.stringify(o)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const t = `${b({ alg: 'none', typ: 'JWT' })}.${b({
      sub: 'u1',
      client_id: 3,
      iss: CHAT_TOKEN_ISSUER,
      aud: CHAT_TOKEN_AUDIENCE,
      exp: now + 60,
    })}.`;
    await expect(verifyChatToken(jwt, t, SECRET)).rejects.toThrow();
  });
});
