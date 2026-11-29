import {
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { attachment_type } from '../../../generated/prisma/enums';

/**
 * P0c: a message may carry only a file this sender uploaded, through this service, recently, once.
 *
 * No new table: the storage path the upload returns is itself the proof. It names the folder, an expiry,
 * a random part and the extension, plus an HMAC over those AND the uploader's user id, made with a key derived
 * from the service's JWT secret. On send the server re-computes it with the SENDER's id: another user's path,
 * a hand-made URL, an expired upload or a changed folder/extension fails. The attachment type comes from the
 * folder, never from the client. Reuse is refused by the caller (a lookup in message_attachments).
 *
 * The client contract does not change: upload still returns `file_url` and `file_type`, and the message still
 * sends them back.
 */
export const UPLOAD_TTL_SECONDS = 24 * 60 * 60;

const FOLDER_TYPE: Record<string, attachment_type> = {
  images: attachment_type.image,
  video: attachment_type.video,
  audio: attachment_type.audio,
  files: attachment_type.file,
};
export const folderFor = (t: attachment_type): string =>
  Object.keys(FOLDER_TYPE).find((f) => FOLDER_TYPE[f] === t) ?? 'files';

// /<folder>/<exp base36>-<32 hex random>-<22 char base64url mac>.<ext>
const PATH_RE =
  /^\/(images|video|audio|files)\/([0-9a-z]{6,10})-([0-9a-f]{32})-([A-Za-z0-9_-]{22})\.([a-z0-9]{2,5})$/;

/** The proof key: HKDF from the service secret, so it is never the JWT key itself. */
export function uploadProofKey(serviceSecret: string): Buffer {
  if (!serviceSecret) throw new Error('no service secret for upload proofs');
  return Buffer.from(
    hkdfSync('sha256', serviceSecret, 'moi-chat', 'chat-upload-proof-v1', 32),
  );
}

const mac = (
  key: Buffer,
  folder: string,
  exp: string,
  rand: string,
  ext: string,
  userId: string,
) =>
  createHmac('sha256', key)
    .update(['v1', folder, exp, rand, ext, userId].join('\n'))
    .digest()
    .subarray(0, 16)
    .toString('base64url');

/** A new storage path for this uploader. */
export function signUploadPath(
  key: Buffer,
  userId: string,
  type: attachment_type,
  ext: string,
  nowSec: number = Math.floor(Date.now() / 1000),
): string {
  if (!userId) throw new Error('no uploader');
  if (!/^[a-z0-9]{2,5}$/.test(ext)) throw new Error('bad extension');
  const folder = folderFor(type);
  const exp = (nowSec + UPLOAD_TTL_SECONDS).toString(36);
  const rand = randomBytes(16).toString('hex');
  return `/${folder}/${exp}-${rand}-${mac(key, folder, exp, rand, ext, userId)}.${ext}`;
}

export type UploadProofResult =
  | { ok: true; fileUrl: string; fileType: attachment_type }
  | {
      ok: false;
      code:
        'ATTACHMENT_INVALID' | 'ATTACHMENT_NOT_YOURS' | 'ATTACHMENT_EXPIRED';
    };

/** Checks a client-sent file_url for this sender. Never trusts the client's type. */
export function verifyUploadPath(
  key: Buffer,
  senderId: string,
  fileUrl: unknown,
  nowSec: number = Math.floor(Date.now() / 1000),
): UploadProofResult {
  if (typeof fileUrl !== 'string')
    return { ok: false, code: 'ATTACHMENT_INVALID' };
  const m = PATH_RE.exec(fileUrl);
  if (!m) return { ok: false, code: 'ATTACHMENT_INVALID' };
  const [, folder, exp, rand, sig, ext] = m;
  const want = Buffer.from(mac(key, folder, exp, rand, ext, senderId));
  const got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got))
    return { ok: false, code: 'ATTACHMENT_NOT_YOURS' };
  if (parseInt(exp, 36) < nowSec)
    return { ok: false, code: 'ATTACHMENT_EXPIRED' };
  return { ok: true, fileUrl, fileType: FOLDER_TYPE[folder] };
}
