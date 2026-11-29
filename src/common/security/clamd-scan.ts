import { connect } from 'net';

/**
 * P0d (CEO row chat P0d, 2026-11-30): the virus scan of a chat upload. The same clamd INSTREAM client as moi-hr-api
 * (src/common/security/clamd-scan.ts, dms-n04 + clamav-retry + clamav-reject-evidence), copied here because the two
 * services share no package; keep the two in step. Node built-in `net` only (no library).
 *
 * CHAT_CLAMAV_HOST unset = no scanner. Then an upload is refused with 503 SCAN_NOT_CONFIGURED (fail closed), unless
 * CHAT_UPLOAD_ALLOW_UNSCANNED=on on a stack that is not production (localhost without clamd).
 * CHAT_CLAMAV_PORT (default 3310), CHAT_CLAMAV_TIMEOUT_MS (default 60000). clamd's StreamMaxLength must be at least
 * the upload limit (25 MB). Running clamd is infrastructure (human CEO); vox already runs one for the api.
 */

/** The only thing the uploader is told about a file the scan refused (km, en); the detection name stays in the audit log. */
export const FILE_REJECTED_KM = 'ឯកសារត្រូវបានបដិសេធ';
export const FILE_REJECTED_EN = 'The file was rejected.';
/** clamd's StreamMaxLength (and MaxFileSize) must be at least the chat upload limit, else big files end here. */
export const SCAN_TOO_LARGE_KM = 'ឯកសារធំពេកមិនអាចពិនិត្យបាន';
export const SCAN_TOO_LARGE_EN = 'The file is too large to be scanned.';
export const SCAN_UNAVAILABLE_KM = 'មិនអាចពិនិត្យឯកសារបានទេ សូមផ្ទុកឡើងម្ដងទៀត';
export const SCAN_UNAVAILABLE_EN =
  'The file could not be scanned. Please upload it again.';

export type ScanVerdict =
  | { verdict: 'clean' }
  | { verdict: 'infected'; signature: string }
  // clamd refused the stream because it is larger than its StreamMaxLength: permanent, never retried
  | { verdict: 'limit_exceeded' };

export interface UploadScanner {
  scan(data: Buffer): Promise<ScanVerdict>;
  /** The engine and signature-DB version for the audit of a rejection (`ClamAV 1.5.4/28191/<date>`); null when it cannot be read. Never throws. */
  version?(): Promise<string | null>;
}

export class ScanUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScanUnavailableError';
  }
}

export interface ClamdConfig {
  host: string;
  port: number;
  timeoutMs: number;
}

export function clamdConfig(
  env: NodeJS.ProcessEnv = process.env,
): ClamdConfig | null {
  const host = (env.CHAT_CLAMAV_HOST ?? '').trim();
  if (!host) return null;
  const port = Number(env.CHAT_CLAMAV_PORT ?? 3310);
  const timeoutMs = Number(env.CHAT_CLAMAV_TIMEOUT_MS ?? 60_000);
  return {
    host,
    port: Number.isInteger(port) && port > 0 && port < 65536 ? port : 3310,
    timeoutMs:
      Number.isFinite(timeoutMs) && timeoutMs >= 1000 ? timeoutMs : 60_000,
  };
}

/** clamd's StreamMaxLength defaults to 25 MB; chunks are well under any limit. */
const CHUNK = 64 * 1024;

/** Reads clamd's one-line answer: `stream: OK`, `stream: <name> FOUND` or `... ERROR`. */
export function parseClamdReply(reply: string): ScanVerdict {
  const line = reply.replace(/\0/g, '').trim();
  if (/:\s*OK$/.test(line)) return { verdict: 'clean' };
  if (/size limit exceeded/i.test(line)) return { verdict: 'limit_exceeded' };
  const found = /:\s*(.+)\s+FOUND$/.exec(line);
  if (found) return { verdict: 'infected', signature: found[1].slice(0, 120) };
  throw new ScanUnavailableError(
    `clamd answered: ${line.slice(0, 120) || 'nothing'}`,
  );
}

export class ClamdScanner implements UploadScanner {
  constructor(private readonly config: ClamdConfig) {}

  /** clamd's VERSION command; best effort (null on any error or after 5 s), never blocks a rejection. */
  version(): Promise<string | null> {
    return new Promise((resolve) => {
      const socket = connect({
        host: this.config.host,
        port: this.config.port,
      });
      const chunks: Buffer[] = [];
      let done = false;
      const finish = (v: string | null) => {
        if (done) return;
        done = true;
        socket.destroy();
        resolve(v);
      };
      socket.setTimeout(5000, () => finish(null));
      socket.on('error', () => finish(null));
      socket.on('data', (c) => chunks.push(c));
      socket.on('end', () =>
        finish(
          Buffer.concat(chunks)
            .toString('utf8')
            .replace(/\0/g, '')
            .trim()
            .slice(0, 120) || null,
        ),
      );
      socket.on('connect', () => socket.write('zVERSION\0'));
    });
  }

  scan(data: Buffer): Promise<ScanVerdict> {
    return new Promise((resolve, reject) => {
      const socket = connect({
        host: this.config.host,
        port: this.config.port,
      });
      const chunks: Buffer[] = [];
      let done = false;
      const finish = (fn: () => void) => {
        if (done) return;
        done = true;
        socket.destroy();
        fn();
      };
      socket.setTimeout(this.config.timeoutMs, () =>
        finish(() => reject(new ScanUnavailableError('clamd timed out'))),
      );
      socket.on('error', (e) =>
        finish(() => {
          // clamd answers "INSTREAM size limit exceeded. ERROR" and closes while we are still writing: the reply can arrive
          // before the EPIPE, and that answer is a permanent refusal, not an outage
          const said = Buffer.concat(chunks).toString('utf8');
          if (/size limit exceeded/i.test(said))
            return resolve({ verdict: 'limit_exceeded' });
          reject(new ScanUnavailableError(`clamd: ${e.message}`));
        }),
      );
      socket.on('data', (c) => chunks.push(c));
      socket.on('end', () =>
        finish(() => {
          try {
            resolve(parseClamdReply(Buffer.concat(chunks).toString('utf8')));
          } catch (e) {
            reject(
              e instanceof Error ? e : new ScanUnavailableError(String(e)),
            );
          }
        }),
      );
      socket.on('connect', () => {
        socket.write('zINSTREAM\0');
        for (let o = 0; o < data.length; o += CHUNK) {
          const part = data.subarray(o, o + CHUNK);
          const len = Buffer.alloc(4);
          len.writeUInt32BE(part.length, 0);
          socket.write(len);
          socket.write(part);
        }
        socket.write(Buffer.alloc(4)); // zero length ends the stream
      });
    });
  }
}

const on = (v: string | undefined) =>
  /^(1|on|true|yes)$/i.test((v ?? '').trim());

/** Unscanned uploads are allowed only by CHAT_UPLOAD_ALLOW_UNSCANNED=on, and never with NODE_ENV=production. */
export function allowUnscanned(env: NodeJS.ProcessEnv = process.env): boolean {
  return on(env.CHAT_UPLOAD_ALLOW_UNSCANNED) && env.NODE_ENV !== 'production';
}
