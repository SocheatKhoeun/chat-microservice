import { ServiceUnavailableException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../prisma/prisma.service';
import { SettingService } from './setting.service';
import { randomBytes } from 'node:crypto';
import {
  KeyringError,
  setMessageKeyringForTest,
  type MessageKeyring,
} from '../../../common/utils/message-keyring';
import {
  isSealedTurnSecret,
  openTurnSecret,
  sealTurnSecret,
} from './turn-secret-seal';
import { sealGifKey } from '../../../modules/gifs/gif-key-seal';

describe('SettingService', () => {
  let service: SettingService;
  let findMany: jest.Mock;
  let findUnique: jest.Mock;
  let updateMany: jest.Mock;

  beforeEach(async () => {
    findMany = jest.fn();
    findUnique = jest.fn();
    updateMany = jest.fn().mockResolvedValue({ count: 1 });
    // the existing cases run without a keyring (legacy mode); the at-rest cases set one
    setMessageKeyringForTest(null);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SettingService,
        {
          provide: PrismaService,
          useValue: {
            settings: {
              findMany,
              findUnique,
              updateMany,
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

  describe('turn_secret sealed at rest (chat-turn-secret-at-rest)', () => {
    const SECRET = 'turn-shared-secret-' + 'x'.repeat(24);
    const kr = (id = 'k1', key = randomBytes(32)): MessageKeyring => ({
      activeId: id,
      keys: new Map([[id, key]]),
    });
    let logs: string[];
    let spy: jest.SpyInstance;
    beforeEach(() => {
      logs = [];
      spy = jest
        .spyOn(console, 'log')
        .mockImplementation((l: unknown) => void logs.push(String(l)));
    });
    afterEach(() => {
      spy.mockRestore();
      setMessageKeyringForTest(undefined);
    });
    const rows = (secret: string) => [
      { key: 'turn_secret', value: secret },
      { key: 'turn_urls', value: 'turn:turn.example.com:3478' },
    ];
    type UpdateArg = {
      where: { key: string; value: string };
      data: { value: string };
    };
    const updated = (i = 0) => (updateMany.mock.calls as [UpdateArg][])[i][0];
    const noLeak = () =>
      expect(logs.join('\n')).not.toContain(SECRET.slice(0, 12));

    it('seal -> open round trip; the stored form is t1.<id>.<base64>, never the secret', () => {
      const k = kr();
      const sealed = sealTurnSecret(SECRET, k);
      expect(sealed).toMatch(/^t1\.k1\.[A-Za-z0-9+/]+={0,2}$/);
      expect(sealed).not.toContain(SECRET);
      expect(isSealedTurnSecret(sealed)).toBe(true);
      expect(isSealedTurnSecret(SECRET)).toBe(false);
      expect(openTurnSecret(sealed, k)).toBe(SECRET);
      expect(sealTurnSecret(SECRET, k)).not.toBe(sealed); // a fresh IV each time
      expect(sealed.length).toBeLessThanOrEqual(255);
    });

    it('refuses a wrong KEK, a lost key id, tampering, and another purpose (AAD)', () => {
      const k = kr();
      const sealed = sealTurnSecret(SECRET, k);
      expect(() => openTurnSecret(sealed, kr('k1'))).toThrow(KeyringError);
      expect(() => openTurnSecret(sealed, kr('k2'))).toThrow(KeyringError);
      expect(() => openTurnSecret(sealed, null)).toThrow(KeyringError);
      const body = Buffer.from(sealed.split('.')[2], 'base64');
      body[body.length - 1] ^= 1;
      expect(() =>
        openTurnSecret(`t1.k1.${body.toString('base64')}`, k),
      ).toThrow(KeyringError);
      // a sealed GIF key (same KEK, other AAD) never opens as the TURN secret
      const gif = sealGifKey(SECRET, k).replace(/^g1\./, 't1.');
      expect(() => openTurnSecret(gif, k)).toThrow(KeyringError);
      try {
        openTurnSecret(sealed, kr('k1'));
      } catch (e) {
        expect(String((e as Error).message)).not.toContain(SECRET);
      }
    });

    it('reads a sealed row with the keyring; nothing is rewritten', async () => {
      const k = kr();
      setMessageKeyringForTest(k);
      findMany.mockResolvedValue(rows(sealTurnSecret(SECRET, k)));
      expect((await service.getTurnSettings()).secret).toBe(SECRET);
      expect(updateMany).not.toHaveBeenCalled();
      noLeak();
    });

    it('a sealed row under a wrong KEK is refused with 503 CALLS_NOT_CONFIGURED, never the secret', async () => {
      setMessageKeyringForTest(kr('k1'));
      findMany.mockResolvedValue(rows(sealTurnSecret(SECRET, kr('k1'))));
      const e = (await service
        .getTurnSettings()
        .catch((x: unknown) => x)) as ServiceUnavailableException;
      expect(e).toBeInstanceOf(ServiceUnavailableException);
      expect((e.getResponse() as { code: string }).code).toBe(
        'CALLS_NOT_CONFIGURED',
      );
      expect(JSON.stringify(e.getResponse())).not.toContain(SECRET);
      expect(logs.some((l) => l.includes('"problem":"unreadable"'))).toBe(true);
      noLeak();
    });

    it('an old plain row is still read once and sealed in place (compare-and-swap on the old value)', async () => {
      const k = kr();
      setMessageKeyringForTest(k);
      findMany.mockResolvedValue(rows(SECRET));
      expect((await service.getTurnSettings()).secret).toBe(SECRET);
      expect(updateMany).toHaveBeenCalledTimes(1);
      const arg = updated();
      expect(arg.where).toEqual({ key: 'turn_secret', value: SECRET });
      expect(isSealedTurnSecret(arg.data.value)).toBe(true);
      expect(openTurnSecret(arg.data.value, k)).toBe(SECRET);
      expect(logs.some((l) => l.includes('"action":"sealed"'))).toBe(true);
      noLeak();
    });

    it('no keyring: a plain row keeps working (legacy mode) with a warning, nothing written', async () => {
      setMessageKeyringForTest(null);
      findMany.mockResolvedValue(rows(SECRET));
      expect((await service.getTurnSettings()).secret).toBe(SECRET);
      expect(updateMany).not.toHaveBeenCalled();
      expect(
        logs.some((l) => l.includes('"problem":"not_sealed_no_keyring"')),
      ).toBe(true);
      noLeak();
    });

    it('a secret too long to seal into VarChar(255) is left as it is', async () => {
      setMessageKeyringForTest(kr());
      findMany.mockResolvedValue(rows('s'.repeat(200)));
      expect((await service.getTurnSettings()).secret).toBe('s'.repeat(200));
      expect(updateMany).not.toHaveBeenCalled();
      expect(logs.some((l) => l.includes('too_long_to_seal'))).toBe(true);
    });

    it('boot: seals a plain row once; a sealed row or no row is left alone; a DB error does not stop boot', async () => {
      const k = kr();
      setMessageKeyringForTest(k);
      findUnique.mockResolvedValueOnce({ key: 'turn_secret', value: SECRET });
      await service.onApplicationBootstrap();
      expect(updateMany).toHaveBeenCalledTimes(1);
      expect(openTurnSecret(updated().data.value, k)).toBe(SECRET);
      findUnique.mockResolvedValueOnce({
        key: 'turn_secret',
        value: sealTurnSecret(SECRET, k),
      });
      await service.onApplicationBootstrap();
      findUnique.mockResolvedValueOnce(null);
      await service.onApplicationBootstrap();
      expect(updateMany).toHaveBeenCalledTimes(1);
      findUnique.mockRejectedValueOnce(new Error('db down'));
      await expect(service.onApplicationBootstrap()).resolves.toBeUndefined();
      expect(logs.some((l) => l.includes('boot_check_failed'))).toBe(true);
      noLeak();
    });
  });
});
