import { ServiceUnavailableException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../prisma/prisma.service';
import { SettingService } from './setting.service';

describe('SettingService', () => {
  let service: SettingService;
  let findMany: jest.Mock;

  beforeEach(async () => {
    findMany = jest.fn();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SettingService,
        {
          provide: PrismaService,
          useValue: {
            settings: {
              findMany,
            },
          },
        },
      ],
    }).compile();

    service = module.get<SettingService>(SettingService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('getTurnSettings', () => {
    it('parses turn_urls into a trimmed array and falls back to a 3600s TTL when unset', async () => {
      findMany.mockResolvedValue([
        { key: 'turn_secret', value: 'shared-secret' },
        {
          key: 'turn_urls',
          value: ' stun:turn.example.com:3478 , turn:turn.example.com:3478 ',
        },
      ]);

      const result = await service.getTurnSettings();

      expect(result).toEqual({
        secret: 'shared-secret',
        urls: ['stun:turn.example.com:3478', 'turn:turn.example.com:3478'],
        ttlSeconds: 3600,
      });
    });

    it('uses a configured turn_credential_ttl_seconds when present', async () => {
      findMany.mockResolvedValue([
        { key: 'turn_secret', value: 'shared-secret' },
        { key: 'turn_urls', value: 'turn:turn.example.com:3478' },
        { key: 'turn_credential_ttl_seconds', value: '600' },
      ]);

      const result = await service.getTurnSettings();
      expect(result.ttlSeconds).toBe(600);
    });

    it('throws when turn_secret or turn_urls is missing rather than returning a half-configured result', async () => {
      findMany.mockResolvedValue([
        { key: 'turn_secret', value: 'shared-secret' },
      ]);

      await expect(service.getTurnSettings()).rejects.toThrow(
        ServiceUnavailableException,
      );
    });
  });

  describe('missing settings answer 503 with a code (never 500)', () => {
    const code = async (p: Promise<unknown>) => {
      const e = (await p.catch(
        (x: unknown) => x,
      )) as ServiceUnavailableException;
      expect(e).toBeInstanceOf(ServiceUnavailableException);
      expect(e.getStatus()).toBe(503);
      return (e.getResponse() as { code: string }).code;
    };

    it('TURN: CALLS_NOT_CONFIGURED', async () => {
      findMany.mockResolvedValue([{ key: 'turn_urls', value: 'turn:x:3478' }]);
      expect(await code(service.getTurnSettings())).toBe(
        'CALLS_NOT_CONFIGURED',
      );
    });

    it('S3: STORAGE_NOT_CONFIGURED when no row or a required key is missing', async () => {
      findMany.mockResolvedValue([]);
      expect(await code(service.getS3Settings())).toBe(
        'STORAGE_NOT_CONFIGURED',
      );
      findMany.mockResolvedValue([
        { key: 's3_endpoint', value: '127.0.0.1' },
        { key: 's3_access_key', value: 'a' },
        { key: 's3_bucket_name', value: 'b' },
      ]);
      expect(await code(service.getS3Settings())).toBe(
        'STORAGE_NOT_CONFIGURED',
      );
    });

    it('S3: a database failure is not hidden as "not configured"', async () => {
      findMany.mockRejectedValue(new Error('pool timeout'));
      await expect(service.getS3Settings()).rejects.toThrow('pool timeout');
    });

    it('S3: a complete set parses port and TLS', async () => {
      findMany.mockResolvedValue([
        { key: 's3_endpoint', value: '127.0.0.1' },
        { key: 's3_access_key', value: 'a' },
        { key: 's3_secret_key', value: 's' },
        { key: 's3_bucket_name', value: 'chat' },
        { key: 's3_port', value: '3214' },
        { key: 's3_use_ssl', value: 'false' },
      ]);
      await expect(service.getS3Settings()).resolves.toEqual({
        s3Endpoint: '127.0.0.1',
        s3AccessKey: 'a',
        s3SecretKey: 's',
        s3BucketName: 'chat',
        s3Port: 3214,
        s3UseSsl: false,
      });
    });
  });
});
