import { AddressInfo, Server, Socket, createServer } from 'net';
import {
  ClamdScanner,
  ScanUnavailableError,
  allowUnscanned,
  clamdConfig,
  parseClamdReply,
} from './clamd-scan';

describe('clamdConfig / allowUnscanned', () => {
  it('no CHAT_CLAMAV_HOST: no scanner', () => {
    expect(clamdConfig({})).toBeNull();
    expect(clamdConfig({ CHAT_CLAMAV_HOST: '  ' })).toBeNull();
    expect(clamdConfig({ DMS_CLAMAV_HOST: '127.0.0.1' })).toBeNull();
  });

  it('reads host, port and timeout; bad numbers fall back to defaults', () => {
    expect(
      clamdConfig({
        CHAT_CLAMAV_HOST: '127.0.0.1',
        CHAT_CLAMAV_PORT: '3224',
        CHAT_CLAMAV_TIMEOUT_MS: '5000',
      }),
    ).toEqual({ host: '127.0.0.1', port: 3224, timeoutMs: 5000 });
    expect(
      clamdConfig({
        CHAT_CLAMAV_HOST: 'clamd',
        CHAT_CLAMAV_PORT: '99999',
        CHAT_CLAMAV_TIMEOUT_MS: '5',
      }),
    ).toEqual({ host: 'clamd', port: 3310, timeoutMs: 60000 });
  });

  it('unscanned uploads only with the flag on, never in production', () => {
    expect(allowUnscanned({})).toBe(false);
    expect(allowUnscanned({ CHAT_UPLOAD_ALLOW_UNSCANNED: 'on' })).toBe(true);
    expect(allowUnscanned({ CHAT_UPLOAD_ALLOW_UNSCANNED: 'off' })).toBe(false);
    expect(
      allowUnscanned({
        CHAT_UPLOAD_ALLOW_UNSCANNED: 'on',
        NODE_ENV: 'production',
      }),
    ).toBe(false);
  });
});

describe('parseClamdReply', () => {
  it('OK, FOUND and the size limit', () => {
    expect(parseClamdReply('stream: OK\0')).toEqual({ verdict: 'clean' });
    expect(parseClamdReply('stream: Eicar-Test-Signature FOUND\0')).toEqual({
      verdict: 'infected',
      signature: 'Eicar-Test-Signature',
    });
    expect(parseClamdReply('INSTREAM size limit exceeded. ERROR\0')).toEqual({
      verdict: 'limit_exceeded',
    });
  });

  it('anything else is an outage, not a clean file', () => {
    expect(() => parseClamdReply('')).toThrow(ScanUnavailableError);
    expect(() => parseClamdReply('stream: lstat() failed ERROR')).toThrow(
      ScanUnavailableError,
    );
  });
});

/** A fake clamd: collects the INSTREAM chunks, then answers with `answer(bytes)` (or nothing). */
function fakeClamd(answer: (data: Buffer, cmd: string) => string | null) {
  const seen: { cmd: string; data: Buffer }[] = [];
  const server: Server = createServer((sock: Socket) => {
    let buf = Buffer.alloc(0);
    sock.on('data', (c: Buffer) => {
      buf = Buffer.concat([buf, c]);
      const nul = buf.indexOf(0);
      if (nul < 0) return;
      const cmd = buf.subarray(0, nul).toString();
      if (cmd === 'zVERSION') {
        sock.end('ClamAV 1.5.4/28191/Mon Nov 30 2026\0');
        return;
      }
      // INSTREAM: <len32><bytes>... <0000>
      const parts: Buffer[] = [];
      let o = nul + 1;
      for (;;) {
        if (buf.length < o + 4) return;
        const n = buf.readUInt32BE(o);
        if (n === 0) break;
        if (buf.length < o + 4 + n) return;
        parts.push(buf.subarray(o + 4, o + 4 + n));
        o += 4 + n;
      }
      const data = Buffer.concat(parts);
      seen.push({ cmd, data });
      const a = answer(data, cmd);
      if (a !== null) sock.end(a);
    });
  });
  return new Promise<{
    port: number;
    seen: typeof seen;
    close: () => Promise<void>;
  }>((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({
        port: (server.address() as AddressInfo).port,
        seen,
        close: () => new Promise((r) => server.close(() => r())),
      }),
    ),
  );
}

describe('ClamdScanner against a fake clamd', () => {
  const EICAR = Buffer.from('X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD');

  it('streams the whole file in chunks and reads OK', async () => {
    const f = await fakeClamd(() => 'stream: OK\0');
    const big = Buffer.alloc(200 * 1024, 7);
    const v = await new ClamdScanner({
      host: '127.0.0.1',
      port: f.port,
      timeoutMs: 5000,
    }).scan(big);
    expect(v).toEqual({ verdict: 'clean' });
    expect(f.seen[0].cmd).toBe('zINSTREAM');
    expect(f.seen[0].data.equals(big)).toBe(true);
    await f.close();
  });

  it('FOUND is infected with the signature; version() reads the engine', async () => {
    const f = await fakeClamd((d) =>
      d.includes('EICAR')
        ? 'stream: Eicar-Test-Signature FOUND\0'
        : 'stream: OK\0',
    );
    const s = new ClamdScanner({
      host: '127.0.0.1',
      port: f.port,
      timeoutMs: 5000,
    });
    expect(await s.scan(EICAR)).toEqual({
      verdict: 'infected',
      signature: 'Eicar-Test-Signature',
    });
    expect(await s.version()).toBe('ClamAV 1.5.4/28191/Mon Nov 30 2026');
    await f.close();
  });

  it('no clamd listening: ScanUnavailableError; version() is null', async () => {
    const f = await fakeClamd(() => null);
    const port = f.port;
    await f.close();
    const s = new ClamdScanner({ host: '127.0.0.1', port, timeoutMs: 5000 });
    await expect(s.scan(EICAR)).rejects.toBeInstanceOf(ScanUnavailableError);
    expect(await s.version()).toBeNull();
  });

  it('clamd silent past the timeout: ScanUnavailableError', async () => {
    const f = await fakeClamd(() => null);
    await expect(
      new ClamdScanner({
        host: '127.0.0.1',
        port: f.port,
        timeoutMs: 1000,
      }).scan(EICAR),
    ).rejects.toThrow('clamd timed out');
    await f.close();
  });
});
