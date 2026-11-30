import { attachment_type } from '../../../generated/prisma/enums';
import {
  UPLOAD_TTL_SECONDS,
  signUploadPath,
  uploadProofKey,
  verifyUploadPath,
} from './upload-proof.util';

const key = uploadProofKey('service-secret');
const NOW = 1_800_000_000;

describe('upload proof (P0c)', () => {
  it('the uploader can use their own path; the type comes from the folder', () => {
    for (const [t, folder] of [
      [attachment_type.image, 'images'],
      [attachment_type.video, 'video'],
      [attachment_type.audio, 'audio'],
      [attachment_type.file, 'files'],
    ] as const) {
      const p = signUploadPath(key, 'user-a', t, 'pdf', NOW);
      expect(p.startsWith(`/${folder}/`)).toBe(true);
      expect(p.length).toBeLessThanOrEqual(255);
      expect(verifyUploadPath(key, 'user-a', p, NOW)).toEqual({
        ok: true,
        fileUrl: p,
        fileType: t,
      });
    }
  });

  it('a foreign upload (another user’s path) is NOT_YOURS', () => {
    const p = signUploadPath(key, 'user-a', attachment_type.image, 'png', NOW);
    expect(verifyUploadPath(key, 'user-b', p, NOW)).toEqual({
      ok: false,
      code: 'ATTACHMENT_NOT_YOURS',
    });
  });

  it('a path signed with another key (another deployment) is NOT_YOURS', () => {
    const p = signUploadPath(
      uploadProofKey('other'),
      'user-a',
      attachment_type.image,
      'png',
      NOW,
    );
    expect(verifyUploadPath(key, 'user-a', p, NOW)).toMatchObject({
      code: 'ATTACHMENT_NOT_YOURS',
    });
  });

  it.each([
    ['an outside URL', 'https://evil.example/x.png'],
    ['a protocol-relative URL', '//evil.example/images/x.png'],
    ['path traversal', '/images/../files/abc.png'],
    ['an old uuid path', '/images/0b8f7a52-1d2e-4c4f-9d5a-1f2e3d4c5b6a.png'],
    [
      'a query string',
      `${signUploadPath(key, 'user-a', attachment_type.image, 'png', NOW)}?x=1`,
    ],
    ['empty', ''],
    ['not a string', 42],
  ])('%s is INVALID', (_n, url) => {
    expect(verifyUploadPath(key, 'user-a', url, NOW)).toEqual({
      ok: false,
      code: 'ATTACHMENT_INVALID',
    });
  });

  it('a type spoof (moving a file path into images/) breaks the proof', () => {
    const p = signUploadPath(key, 'user-a', attachment_type.file, 'pdf', NOW);
    const spoof = p.replace('/files/', '/images/');
    expect(verifyUploadPath(key, 'user-a', spoof, NOW)).toMatchObject({
      code: 'ATTACHMENT_NOT_YOURS',
    });
    const ext = p.replace(/\.pdf$/, '.png');
    expect(verifyUploadPath(key, 'user-a', ext, NOW)).toMatchObject({
      code: 'ATTACHMENT_NOT_YOURS',
    });
  });

  it('a longer expiry written into the path breaks the proof', () => {
    const p = signUploadPath(key, 'user-a', attachment_type.image, 'png', NOW);
    const longer = p.replace(
      /\/images\/([0-9a-z]+)-/,
      (_m, e: string) => `/images/${(parseInt(e, 36) + 99999).toString(36)}-`,
    );
    expect(verifyUploadPath(key, 'user-a', longer, NOW)).toMatchObject({
      code: 'ATTACHMENT_NOT_YOURS',
    });
  });

  it('expires after the TTL', () => {
    const p = signUploadPath(key, 'user-a', attachment_type.image, 'png', NOW);
    expect(
      verifyUploadPath(key, 'user-a', p, NOW + UPLOAD_TTL_SECONDS).ok,
    ).toBe(true);
    expect(
      verifyUploadPath(key, 'user-a', p, NOW + UPLOAD_TTL_SECONDS + 1),
    ).toEqual({ ok: false, code: 'ATTACHMENT_EXPIRED' });
  });

  it('refuses to sign without an uploader, a bad extension or a secret', () => {
    expect(() =>
      signUploadPath(key, '', attachment_type.image, 'png'),
    ).toThrow();
    expect(() =>
      signUploadPath(key, 'u', attachment_type.image, 'p/../x'),
    ).toThrow();
    expect(() => uploadProofKey('')).toThrow();
  });

  it('the proof key is not the service secret', () => {
    expect(key.toString('utf8')).not.toContain('service-secret');
    expect(key).toHaveLength(32);
  });
});
