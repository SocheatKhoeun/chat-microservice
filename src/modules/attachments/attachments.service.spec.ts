import { ServiceUnavailableException } from '@nestjs/common';
import { AttachmentsService } from './attachments.service';
import { SettingService } from '../../core/services/setting/setting.service';

const bucketExists = jest.fn();
const putObject = jest.fn();
jest.mock('minio', () => ({
  Client: jest.fn().mockImplementation(() => ({ bucketExists, putObject })),
}));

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
    expect(
      await code(make().upload(Buffer.from('x'), 'a.png', 'image/png')),
    ).toBe('STORAGE_BUCKET_MISSING');
    expect(putObject).not.toHaveBeenCalled();
  });

  it('an unreachable store is 503 STORAGE_UNAVAILABLE', async () => {
    bucketExists.mockRejectedValue(new Error('connect ECONNREFUSED'));
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    expect(
      await code(make().upload(Buffer.from('x'), 'a.png', 'image/png')),
    ).toBe('STORAGE_UNAVAILABLE');
  });

  it('settings not configured pass through as 503', async () => {
    const s = new AttachmentsService({
      getS3Settings: jest
        .fn()
        .mockRejectedValue(
          new ServiceUnavailableException({ code: 'STORAGE_NOT_CONFIGURED' }),
        ),
    } as unknown as SettingService);
    expect(await code(s.upload(Buffer.from('x'), 'a.png', 'image/png'))).toBe(
      'STORAGE_NOT_CONFIGURED',
    );
  });

  it('a configured store uploads', async () => {
    bucketExists.mockResolvedValue(true);
    putObject.mockResolvedValue({});
    await expect(
      make().upload(Buffer.from('x'), 'a.png', 'image/png'),
    ).resolves.toBeDefined();
    expect(putObject).toHaveBeenCalledTimes(1);
  });
});
