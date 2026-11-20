import { BlockList, isIP } from 'node:net';

/**
 * sec-chat-token (b): per-client limits on the client-credential (Basic) routes, /v1/auth/login and v1/server/*.
 * Every switch is a column of the authenticated client's own oauth_clients row, never a request header.
 *
 * - server_ip_allowlist: optional source IPs / CIDRs (IPv4 or IPv6, comma or space separated). When it holds
 *   at least one valid entry, those routes answer only to a matching source address.
 * - login_server_only (default false): ON = those routes are for the client's own servers only, so they need
 *   the allow-list; ON with no valid entry refuses every call (fails closed).
 *
 * The source address is the TCP peer (req.socket), never X-Forwarded-For / X-Real-IP, which a caller can set.
 */
export type ClientAccessRow = {
  login_server_only?: boolean | null;
  server_ip_allowlist?: string | null;
};

export type ClientRouteRefusal = 'no_allowlist' | 'ip_not_allowed';

/** The TCP peer address; an IPv4-mapped IPv6 address (::ffff:a.b.c.d) as plain IPv4. */
export function sourceIp(req: {
  socket?: { remoteAddress?: string | null } | null;
}): string {
  const raw = (req.socket?.remoteAddress ?? '').trim();
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(raw);
  return mapped ? mapped[1] : raw;
}

/** The valid entries of an allow-list as a BlockList (invalid entries are skipped and not counted). */
export function parseAllowList(raw: string | null | undefined): {
  list: BlockList;
  count: number;
} {
  const list = new BlockList();
  let count = 0;
  for (const entry of (raw ?? '').split(/[\s,]+/)) {
    if (!entry) continue;
    const [addr, bits, extra] = entry.split('/');
    const family = isIP(addr);
    if (!family || extra !== undefined) continue;
    const type = family === 6 ? 'ipv6' : 'ipv4';
    if (bits === undefined) {
      list.addAddress(addr, type);
    } else {
      const prefix = /^\d{1,3}$/.test(bits) ? Number(bits) : NaN;
      if (!(prefix >= 0 && prefix <= (family === 6 ? 128 : 32))) continue;
      list.addSubnet(addr, prefix, type);
    }
    count++;
  }
  return { list, count };
}

/** null = allowed; otherwise why this client may not use a Basic route from this source address. */
export function clientRouteRefusal(
  client: ClientAccessRow,
  ip: string,
): ClientRouteRefusal | null {
  const { list, count } = parseAllowList(client.server_ip_allowlist);
  if (count === 0) return client.login_server_only ? 'no_allowlist' : null;
  const family = isIP(ip);
  if (!family) return 'ip_not_allowed';
  return list.check(ip, family === 6 ? 'ipv6' : 'ipv4')
    ? null
    : 'ip_not_allowed';
}
