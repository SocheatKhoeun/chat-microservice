import { HttpException, ServiceUnavailableException } from '@nestjs/common';
import { AttachmentsService } from './attachments.service';
import {
  uploadProofKey,
  verifyUploadPath,
} from '../../common/utils/upload-proof.util';
import { SettingService } from '../../core/services/setting/setting.service';

const bucketExists = jest.fn();
const putObject = jest.fn<
  Promise<unknown>,
  [string, string, Buffer, number, Record<string, string>]
>();
jest.mock('minio', () => ({
  Client: jest.fn().mockImplementation(() => ({ bucketExists, putObject })),
}));

const PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0,
]);
const S3 = {
  s3Endpoint: 'http://127.0.0.1',
  s3AccessKey: 'a',
  s3SecretKey: 's',
  s3BucketName: 'chat',
  s3Port: 3214,
  s3UseSsl: false,
};
const make = () =>
  new AttachmentsService({
    getS3Settings: jest.fn().mockResolvedValue(S3),
    getSecret: jest.fn().mockResolvedValue('test-secret'),
  } as unknown as SettingService);
const code = async (p: Promise<unknown>) => {
  const e = (await p.catch((x: unknown) => x)) as ServiceUnavailableException;
  expect(e).toBeInstanceOf(ServiceUnavailableException);
  return (e.getResponse() as { code: string }).code;
};

describe('AttachmentsService storage errors', () => {
  beforeEach(() => jest.clearAllMocks());

  it('a missing bucket is 503 STORAGE_BUCKET_MISSING, not 500', async () => {
    bucketExists.mockResolvedValue(false);
    expect(await code(make().upload(PNG, 'a.png', 'image/png', 'user-a'))).toBe(
      'STORAGE_BUCKET_MISSING',
    );
    expect(putObject).not.toHaveBeenCalled();
  });

  it('an unreachable store is 503 STORAGE_UNAVAILABLE', async () => {
    bucketExists.mockRejectedValue(new Error('connect ECONNREFUSED'));
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    expect(await code(make().upload(PNG, 'a.png', 'image/png', 'user-a'))).toBe(
      'STORAGE_UNAVAILABLE',
    );
  });

  it('settings not configured pass through as 503', async () => {
    const s = new AttachmentsService({
      getS3Settings: jest
        .fn()
        .mockRejectedValue(
          new ServiceUnavailableException({ code: 'STORAGE_NOT_CONFIGURED' }),
        ),
    } as unknown as SettingService);
    expect(await code(s.upload(PNG, 'a.png', 'image/png', 'user-a'))).toBe(
      'STORAGE_NOT_CONFIGURED',
    );
  });

  it('a configured store uploads', async () => {
    bucketExists.mockResolvedValue(true);
    putObject.mockResolvedValue({});
    await expect(
      make().upload(PNG, 'a.png', 'image/png', 'user-a'),
    ).resolves.toBeDefined();
    expect(putObject).toHaveBeenCalledTimes(1);
  });

  it("stores the sniffed type, our extension and a Content-Disposition, never the client's", async () => {
    bucketExists.mockResolvedValue(true);
    putObject.mockResolvedValue({});
    const r = await make().upload(PNG, 'cat.html', 'text/html', 'user-a');
    expect(r.file_type).toBe('image');
    expect(r.file_url).toMatch(
      /^\/images\/[0-9a-z]+-[0-9a-f]{32}-[A-Za-z0-9_-]{22}\.png$/,
    );
    // the path proves who uploaded it (P0c)
    const key = uploadProofKey('test-secret');
    expect(verifyUploadPath(key, 'user-a', r.file_url)).toMatchObject({
      ok: true,
      fileType: 'image',
    });
    expect(verifyUploadPath(key, 'user-b', r.file_url)).toMatchObject({
      ok: false,
      code: 'ATTACHMENT_NOT_YOURS',
    });
    const meta = putObject.mock.calls[0][4];
    expect(meta['Content-Type']).toBe('image/png');
    expect(meta['Content-Disposition']).toMatch(/^inline; filename="cat\.png"/);
  });
});

describe('AttachmentsService allowlist (checked before storage)', () => {
  beforeEach(() => jest.clearAllMocks());
  const status = async (p: Promise<unknown>) => {
    const e = (await p.catch((x: unknown) => x)) as HttpException;
    expect(e).toBeInstanceOf(HttpException);
    return [e.getStatus(), (e.getResponse() as { code: string }).code];
  };

  it.each([
    [
      'a renamed .exe',
      Buffer.from('MZ\x90\x00 This program cannot be run in DOS mode'),
      'invoice.pdf',
      'application/pdf',
    ],
    [
      'html sent as png',
      Buffer.from('<html><script>alert(1)</script></html>'),
      'a.png',
      'image/png',
    ],
    [
      'svg',
      Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
      ),
      'a.svg',
      'image/svg+xml',
    ],
  ])(
    '%s -> 415 FILE_TYPE_NOT_ALLOWED, nothing stored',
    async (_n, buf, name, mime) => {
      expect(await status(make().upload(buf, name, mime, 'user-a'))).toEqual([
        415,
        'FILE_TYPE_NOT_ALLOWED',
      ]);
      expect(bucketExists).not.toHaveBeenCalled();
      expect(putObject).not.toHaveBeenCalled();
    },
  );

  it('an empty file -> 400 FILE_EMPTY', async () => {
    expect(
      await status(
        make().upload(Buffer.alloc(0), 'a.png', 'image/png', 'user-a'),
      ),
    ).toEqual([400, 'FILE_EMPTY']);
  });

  it('a pdf goes to files/ as an attachment download', async () => {
    bucketExists.mockResolvedValue(true);
    putObject.mockResolvedValue({});
    const r = await make().upload(
      Buffer.from('%PDF-1.7\n%%EOF'),
      'r.pdf',
      'image/png',
      'user-a',
    );
    expect(r).toMatchObject({ file_type: 'file' });
    expect(r.file_url).toMatch(/^\/files\/.*\.pdf$/);
    expect(putObject.mock.calls[0][4]['Content-Disposition']).toMatch(
      /^attachment;/,
    );
  });
});
