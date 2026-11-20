import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { UnauthorizedException } from '@nestjs/common';
import { hashSync } from 'bcrypt';
import { JwtService } from '@nestjs/jwt';
import { OauthGuard, INVALID_CLIENT } from './oauth.guard';
import {
  clientRouteRefusal,
  parseAllowList,
  sourceIp,
} from './oauth-client-access';
import { LoginService } from '../../../modules/auth/login/login.service';

// jest maps no `src/` alias; the guard only needs the type, the spec hands it a fake
jest.mock(
  'src/core/services/prisma/prisma.service',
  () => ({ PrismaService: class {} }),
  { virtual: true },
);

/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument, @typescript-eslint/require-await */
/**
 * sec-chat-token (b): oauth_clients.login_server_only (default OFF) + server_ip_allowlist (default none) limit
 * the Basic routes (/v1/auth/login, v1/server/*) by the TCP source address. Read from the client's row only.
 */
const SECRET = 'client-pw';
const HASH = hashSync(SECRET, 4);

type Run = { ok?: boolean; e?: any; request: any };
function run(
  client: Record<string, unknown>,
  ip: string,
  opts: { secret?: string; headers?: Record<string, string> } = {},
): Promise<Run> {
  const row = {
    id: 7,
    client_id: 'cid',
    client_secret: HASH,
    is_disabled: false,
    ...client,
  };
  const prisma: any = {
    oauth_clients: { findUnique: jest.fn(async () => row) },
  };
  const request: any = {
    headers: {
      authorization:
        'Basic ' +
        Buffer.from(`cid:${opts.secret ?? SECRET}`).toString('base64'),
      ...(opts.headers ?? {}),
    },
    socket: { remoteAddress: ip },
  };
  const ctx: any = { switchToHttp: () => ({ getRequest: () => request }) };
  return new OauthGuard(prisma).canActivate(ctx).then(
    (ok): Run => ({ ok, request }),
    (e): Run => ({ e, request }),
  );
}
// Cyber nit: a refused source gets exactly the 401 of a wrong secret (status and body), so it never confirms
// that the secret was right
const forbidden = (r: any) => {
  expect(r.e).toBeInstanceOf(UnauthorizedException);
  expect(r.e.getStatus()).toBe(401);
  expect(r.e.getResponse()).toEqual(
    new UnauthorizedException([INVALID_CLIENT]).getResponse(),
  );
  expect(r.request.oauthClient).toBeUndefined();
};

describe('sec-chat-token (b) flag OFF: unchanged', () => {
  it('no flag, no list: any source passes; a wrong secret is still 401', async () => {
    for (const ip of ['203.0.113.9', '10.0.0.5', '::1'])
      expect((await run({}, ip)).ok).toBe(true);
    expect((await run({}, '10.0.0.5', { secret: 'nope' })).e).toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('a list of only invalid entries with the flag off changes nothing', async () => {
    expect(
      (
        await run(
          { server_ip_allowlist: 'nonsense, 999.1.1.1, 10.0.0.0/40' },
          '203.0.113.9',
        )
      ).ok,
    ).toBe(true);
  });
});

describe('sec-chat-token (b) flag ON / allow-list', () => {
  it('login_server_only with no valid allow-list entry: every call refused with the wrong-secret 401 (fails closed)', async () => {
    forbidden(await run({ login_server_only: true }, '127.0.0.1'));
    forbidden(
      await run(
        { login_server_only: true, server_ip_allowlist: 'junk' },
        '10.0.0.5',
      ),
    );
    expect(
      (await run({ login_server_only: true }, '127.0.0.1', { secret: 'x' })).e,
    ).toBeInstanceOf(UnauthorizedException);
  });

  it('allow-list: IPv4 CIDR, exact IPv6, IPv4-mapped IPv6; anything else refused (401)', async () => {
    const c = {
      login_server_only: true,
      server_ip_allowlist: '10.0.0.0/24, 2001:db8::1 192.168.5.7',
    };
    for (const ip of [
      '10.0.0.5',
      '::ffff:10.0.0.7',
      '2001:db8::1',
      '192.168.5.7',
    ])
      expect((await run(c, ip)).ok).toBe(true);
    for (const ip of ['10.0.1.1', '2001:db8::2', '192.168.5.8', '', 'garbage'])
      forbidden(await run(c, ip));
  });

  it('the allow-list applies even with the flag off', async () => {
    forbidden(await run({ server_ip_allowlist: '10.0.0.0/24' }, '203.0.113.9'));
    expect(
      (await run({ server_ip_allowlist: '10.0.0.0/24' }, '10.0.0.9')).ok,
    ).toBe(true);
  });

  it('X-Forwarded-For / X-Real-IP are ignored: only the TCP peer counts', async () => {
    const c = { login_server_only: true, server_ip_allowlist: '10.0.0.5' };
    forbidden(
      await run(c, '203.0.113.9', {
        headers: { 'x-forwarded-for': '10.0.0.5', 'x-real-ip': '10.0.0.5' },
      }),
    );
    expect(sourceIp({ socket: { remoteAddress: '::ffff:1.2.3.4' } })).toBe(
      '1.2.3.4',
    );
    expect(sourceIp({})).toBe('');
  });

  it('a header cannot switch a flag: only the row decides', async () => {
    forbidden(
      await run({ login_server_only: true }, '10.0.0.5', {
        headers: {
          'x-login-server-only': 'false',
          'x-server-ip-allowlist': '10.0.0.5',
        },
      }),
    );
  });

  it('parseAllowList counts only valid entries', () => {
    expect(
      parseAllowList(
        '10.0.0.1, 10.0.0.0/8, ::1, fe80::/10, bad, 1.2.3.4/33, 1.2.3.4/x, 1.2.3.4/8/1',
      ).count,
    ).toBe(4);
    expect(parseAllowList(null).count).toBe(0);
    expect(clientRouteRefusal({}, '1.1.1.1')).toBeNull();
  });

  it('OauthGuard is the guard of /v1/auth/login and v1/server/* (where the rule applies)', () => {
    const mod = (p: string) =>
      readFileSync(join(__dirname, '../../../modules', p), 'utf8');
    const login = mod('auth/login/login.controller.ts');
    const server = mod('conversations/conversation-requests.controller.ts');
    expect(login).toMatch(
      /@UseGuards\(OauthGuard\)\s*@Controller\('v1\/auth'\)/,
    );
    expect(server).toMatch(
      /@UseGuards\(OauthGuard\)\s*@Controller\('v1\/server\/conversation-requests'\)/,
    );
  });

  it('sentinel: the check runs after the secret compare, before oauthClient is set; the helper never reads headers', () => {
    const guard = readFileSync(join(__dirname, 'oauth.guard.ts'), 'utf8');
    const cmp = guard.indexOf('await compare(clientSecret');
    const chk = guard.search(
      /clientRouteRefusal\(oauthClient, sourceIp\(request\)\)/,
    );
    const set = guard.indexOf('request.oauthClient = oauthClient;');
    expect(cmp).toBeGreaterThan(0);
    expect(chk).toBeGreaterThan(cmp);
    expect(set).toBeGreaterThan(chk);
    const helper = readFileSync(
      join(__dirname, 'oauth-client-access.ts'),
      'utf8',
    ).replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
    expect(helper).not.toMatch(/headers|forwarded|x-real-ip/i);
    expect(helper).toMatch(/req\.socket\?\.remoteAddress/);
  });
});

describe('sec-chat-token (b) a short chat session works (session_duration 15 min)', () => {
  it('login signs a token whose exp - iat = session_duration (900 s)', async () => {
    const prisma: any = {
      users: {
        findUnique: jest.fn(async () => ({ id: 'u1', oauth_client_id: 7 })),
      },
    };
    const settings: any = {
      getSecret: jest.fn(async () => 'k'.repeat(48)),
      getSessionDuration: jest.fn(async () => '900'),
    };
    const jwt = new JwtService();
    const out = await new LoginService(prisma, jwt, settings).login(7, {
      user_id: 'u1',
    });
    const p: any = jwt.decode(out.access_token);
    expect(p.sub).toBe('u1');
    expect(p.exp - p.iat).toBe(900);
  });
});

describe('sec-chat-token (b) Cyber nit: a right secret from a refused source looks like a wrong secret', () => {
  it('same status and body as a wrong secret', async () => {
    const c = { login_server_only: true, server_ip_allowlist: '10.0.0.5' };
    const right = await run(c, '203.0.113.9');
    const wrong = await run(c, '10.0.0.5', { secret: 'nope' });
    expect(right.e.getStatus()).toBe(wrong.e.getStatus());
    expect(right.e.getResponse()).toEqual(wrong.e.getResponse());
  });
});
