import {
  Injectable,
  InternalServerErrorException,
  OnApplicationBootstrap,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import {
  chatPublicUrl,
  fileTicketKey,
  signFileTicket,
} from '../../../common/utils/file-ticket.util';
import { messageKeyring } from '../../../common/utils/message-keyring';
import { requestSidFor } from '../../../common/utils/file-ticket-session';
import {
  isSealedTurnSecret,
  openTurnSecret,
  sealTurnSecret,
  SETTING_VALUE_MAX,
} from './turn-secret-seal';

export const TURN_SECRET_KEY = 'turn_secret';

/**
 * A feature whose settings are missing is switched off on this deployment, not broken: callers get
 * 503 with a stable `code` (STORAGE_NOT_CONFIGURED, CALLS_NOT_CONFIGURED …) so web and mobile can show
 * "not available here" instead of a server error. A real failure (the database is down) stays a 500.
 */
export function notConfigured(
  code: string,
  message: string,
): ServiceUnavailableException {
  return new ServiceUnavailableException({ statusCode: 503, code, message });
}

@Injectable()
export class SettingService implements OnApplicationBootstrap {
  constructor(private readonly prismaService: PrismaService) {}

  /** Logs events and problems only: never the secret, sealed or not. */
  private log(line: Record<string, string>) {
    console.log(JSON.stringify({ event: 'chat.turn.secret', ...line }));
  }

  /** chat-turn-secret-at-rest: a plain turn_secret left from before is sealed once, at boot. */
  async onApplicationBootstrap() {
    try {
      const row = await this.prismaService.settings.findUnique({
        where: { key: TURN_SECRET_KEY },
      });
      if (row?.value && !isSealedTurnSecret(row.value))
        await this.sealPlainTurnSecret(row.value);
    } catch {
      this.log({ problem: 'boot_check_failed' });
    }
  }

  /**
   * Seals a plain stored turn_secret in place (compare-and-swap on the old value, so a value changed meanwhile is
   * left alone). No keyring: left as it is, with a warning (the legacy mode, as for message keys).
   */
  private async sealPlainTurnSecret(plain: string): Promise<void> {
    const kr = messageKeyring();
    if (!kr) {
      this.log({ problem: 'not_sealed_no_keyring' });
      return;
    }
    const sealed = sealTurnSecret(plain, kr);
    if (sealed.length > SETTING_VALUE_MAX) {
      this.log({ problem: 'too_long_to_seal' });
      return;
    }
    const done = await this.prismaService.settings.updateMany({
      where: { key: TURN_SECRET_KEY, value: plain },
      data: { value: sealed },
    });
    this.log({ action: done.count === 1 ? 'sealed' : 'changed_meanwhile' });
  }

  /** The TURN secret from its stored value: sealed = opened with the keyring (refused when it does not open). */
  private async turnSecret(stored: string): Promise<string> {
    if (isSealedTurnSecret(stored)) {
      try {
        return openTurnSecret(stored, messageKeyring());
      } catch {
        this.log({ problem: 'unreadable' });
        throw notConfigured(
          'CALLS_NOT_CONFIGURED',
          'The TURN secret cannot be read on this deployment!||មិនអាចអានសម្ងាត់ TURN នៅលើការដាក់ពង្រាយនេះបានទេ!',
        );
      }
    }
    // an old plain row (written before sealing, or by an operator by hand): used once more and sealed now
    try {
      await this.sealPlainTurnSecret(stored);
    } catch {
      this.log({ problem: 'seal_failed' });
    }
    return stored;
  }

  async getSecret() {
    const option = await this.prismaService.settings.findUnique({
      where: { key: 'key_secret' },
    });

    if (!option?.value)
      throw new InternalServerErrorException(
        'No jwt secret available!||មិនមាន JWT សម្ងាត់ទេ!',
      );

    return option.value;
  }

  async getSessionDuration() {
    const option = await this.prismaService.settings.findUnique({
      where: { key: 'session_duration' },
    });

    if (!option?.value)
      throw new InternalServerErrorException(
        'No frontend session duration available!||មិនមានរយះពេលការចូលប្រព័ន្ធទេ!',
      );

    return option.value;
  }

  async getS3Settings() {
    const settings = await this.prismaService.settings.findMany({
      where: {
        key: {
          in: [
            's3_endpoint',
            's3_access_key',
            's3_secret_key',
            's3_bucket_name',
            's3_port',
            's3_use_ssl',
          ],
        },
      },
    });

    const settingsMap: Record<string, string> = {};
    settings.forEach((setting) => {
      if (setting.key && setting.value) {
        settingsMap[setting.key] = setting.value;
      }
    });

    if (
      !settingsMap['s3_endpoint'] ||
      !settingsMap['s3_access_key'] ||
      !settingsMap['s3_secret_key'] ||
      !settingsMap['s3_bucket_name']
    )
      throw notConfigured(
        'STORAGE_NOT_CONFIGURED',
        'File storage is not configured!||ការផ្ទុកឯកសារមិនត្រូវបានកំណត់រចនាសម្ព័ន្ធទេ!',
      );

    return {
      s3Endpoint: settingsMap['s3_endpoint'],
      s3AccessKey: settingsMap['s3_access_key'],
      s3SecretKey: settingsMap['s3_secret_key'],
      s3BucketName: settingsMap['s3_bucket_name'],
      s3Port: settingsMap['s3_port'] ? parseInt(settingsMap['s3_port']) : 9000,
      s3UseSsl: settingsMap['s3_use_ssl'] === 'true',
    };
  }

  async getTurnSettings() {
    const settings = await this.prismaService.settings.findMany({
      where: {
        key: {
          in: ['turn_secret', 'turn_urls', 'turn_credential_ttl_seconds'],
        },
      },
    });

    const settingsMap: Record<string, string> = {};
    settings.forEach((setting) => {
      if (setting.key && setting.value)
        settingsMap[setting.key] = setting.value;
    });

    if (!settingsMap['turn_secret'] || !settingsMap['turn_urls'])
      throw notConfigured(
        'CALLS_NOT_CONFIGURED',
        'No TURN server configured for this deployment!||មិនមានម៉ាស៊ីនមេ TURN កំណត់រចនាសម្ព័ន្ធសម្រាប់ការដាក់ពង្រាយនេះទេ!',
      );

    const ttlSeconds = Number(settingsMap['turn_credential_ttl_seconds']);

    return {
      secret: await this.turnSecret(settingsMap['turn_secret']),
      urls: settingsMap['turn_urls']
        .split(',')
        .map((url) => url.trim())
        .filter(Boolean),
      ttlSeconds:
        Number.isFinite(ttlSeconds) && ttlSeconds > 0 ? ttlSeconds : 3600,
    };
  }

  // Folder limits. A missing or invalid value falls back to the default.
  async getFolderLimits() {
    const settings = await this.prismaService.settings.findMany({
      where: {
        key: { in: ['folder_max_per_user', 'folder_max_conversations'] },
      },
    });

    const settingsMap: Record<string, string> = {};
    settings.forEach((setting) => {
      if (setting.key && setting.value)
        settingsMap[setting.key] = setting.value;
    });

    const positiveInt = (value: string | undefined, fallback: number) => {
      const parsed = Number(value);
      return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
    };

    return {
      maxFolders: positiveInt(settingsMap['folder_max_per_user'], 10),
      maxConversations: positiveInt(
        settingsMap['folder_max_conversations'],
        100,
      ),
    };
  }

  /**
   * P1d: the base every attachment path is appended to, for this viewer. With CHAT_PUBLIC_URL set it is chat's own
   * download route with a viewer ticket (chat decrypts and checks access on each open); without it, the bucket URL
   * as before.
   */
  async getFileBaseUrl(viewerId: string): Promise<string> {
    const pub = chatPublicUrl();
    if (!pub) return this.getS3PublicUrl();
    // chat-file-links: the requester's own OMS session rides in the ticket (none for anyone else: such an address only
    // opens where the session check is off)
    const ticket = signFileTicket(
      fileTicketKey(await this.getSecret()),
      viewerId,
      undefined,
      requestSidFor(viewerId),
    );
    return `${pub}/api/v1/attachments/f/${ticket}`;
  }

  async getS3PublicUrl() {
    const settings = await this.prismaService.settings.findUnique({
      where: { key: 's3_public_url' },
    });

    if (!settings?.value)
      throw new InternalServerErrorException([
        'No S3 public URL available!||មិនមាន S3 public URL ទេ!',
      ]);

    return settings.value.replace(/\/+$/, '');
  }

  // async getBackdoorPassword() {
  //   const settingEntity = await this.prismaService.settings.findUnique({
  //     where: { key: 'backdoor_password' },
  //   });

  //   if (!settingEntity) return null;

  //   return settingEntity.value;
  // }
}
