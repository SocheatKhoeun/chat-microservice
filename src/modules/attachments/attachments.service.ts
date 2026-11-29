import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
  ServiceUnavailableException,
  UnprocessableEntityException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import { Client as MinioClient } from 'minio';
import {
  SettingService,
  notConfigured,
} from '../../core/services/setting/setting.service';
import { UploadedAttachmentDto } from './attachments.model';
import { contentDisposition, refineMediaKind, sniffFile } from './file-sniff';
import {
  signUploadPath,
  uploadProofKey,
} from '../../common/utils/upload-proof.util';
import {
  ClamdScanner,
  FILE_REJECTED_EN,
  FILE_REJECTED_KM,
  SCAN_TOO_LARGE_EN,
  SCAN_TOO_LARGE_KM,
  SCAN_UNAVAILABLE_EN,
  SCAN_UNAVAILABLE_KM,
  ScanUnavailableError,
  ScanVerdict,
  UploadScanner,
  allowUnscanned,
  clamdConfig,
} from '../../common/security/clamd-scan';

@Injectable()
export class AttachmentsService {
  private s3Client!: MinioClient;
  private bucketName!: string;
  private initialized = false;
  private readonly audit = new Logger('ChatUploadAudit');

  /** P0d: clamd from CHAT_CLAMAV_*; null = no scanner (then fail closed unless allowUnscanned). Specs replace both. */
  scanner: UploadScanner | null = (() => {
    const c = clamdConfig();
    return c ? new ClamdScanner(c) : null;
  })();
  unscannedAllowed = allowUnscanned();

  constructor(private readonly settingService: SettingService) {}

  /**
   * P0d: every upload is scanned before it is stored, so a refused file is never in storage (nothing to delete).
   * The rejection is audited as one structured log line (ids, hash, size, signature, engine version; never the
   * file name or bytes); the uploader sees only a generic km+en message. Scanner down = 503, never stored unscanned.
   */
  private async scan(buffer: Buffer, uploaderId: string, mime: string) {
    if (!this.scanner) {
      if (this.unscannedAllowed) return;
      throw new ServiceUnavailableException({
        statusCode: 503,
        code: 'SCAN_NOT_CONFIGURED',
        message: `${SCAN_UNAVAILABLE_EN}||${SCAN_UNAVAILABLE_KM}`,
      });
    }
    let v: ScanVerdict;
    try {
      v = await this.scanner.scan(buffer);
    } catch (e) {
      if (!(e instanceof ScanUnavailableError)) throw e;
      this.audit.warn(
        JSON.stringify({
          event: 'chat.upload.scan_unavailable',
          user: uploaderId,
          error: e.message.slice(0, 120),
        }),
      );
      throw new ServiceUnavailableException({
        statusCode: 503,
        code: 'SCAN_UNAVAILABLE',
        message: `${SCAN_UNAVAILABLE_EN}||${SCAN_UNAVAILABLE_KM}`,
      });
    }
    if (v.verdict === 'clean') return;
    const sha256 = createHash('sha256').update(buffer).digest('hex');
    if (v.verdict === 'infected') {
      const scanner =
        (await this.scanner.version?.().catch(() => null)) ?? null;
      this.audit.warn(
        JSON.stringify({
          event: 'chat.upload.rejected',
          reason: 'virus_detected',
          user: uploaderId,
          sha256,
          size: buffer.length,
          type: mime,
          signature: v.signature,
          scanner,
        }),
      );
      throw new UnprocessableEntityException({
        statusCode: 422,
        code: 'FILE_REJECTED',
        message: `${FILE_REJECTED_EN}||${FILE_REJECTED_KM}`,
      });
    }
    this.audit.warn(
      JSON.stringify({
        event: 'chat.upload.rejected',
        reason: 'scan_limit_exceeded',
        user: uploaderId,
        sha256,
        size: buffer.length,
      }),
    );
    throw new UnprocessableEntityException({
      statusCode: 422,
      code: 'FILE_TOO_LARGE_TO_SCAN',
      message: `${SCAN_TOO_LARGE_EN}||${SCAN_TOO_LARGE_KM}`,
    });
  }

  private async initS3() {
    if (this.initialized) return;

    // getS3Settings() answers 503 STORAGE_NOT_CONFIGURED when a required key is missing
    const settings = await this.settingService.getS3Settings();

    this.bucketName = settings.s3BucketName;

    const endpointForClient = settings.s3Endpoint.replace(/^https?:\/\//, '');
    this.s3Client = new MinioClient({
      endPoint: endpointForClient,
      port: settings.s3Port,
      useSSL: settings.s3UseSsl,
      accessKey: settings.s3AccessKey,
      secretKey: settings.s3SecretKey,
    });
    this.initialized = true;
  }

  async upload(
    buffer: Buffer,
    originalName: string,
    mimeType: string,
    uploaderId: string,
  ): Promise<UploadedAttachmentDto> {
    // Allowlist on the bytes first: a refused file never reaches storage, and nothing the client
    // says (name, Content-Type) decides what is allowed or how it is served.
    if (!buffer?.length)
      throw new BadRequestException({
        statusCode: 400,
        code: 'FILE_EMPTY',
        message: 'The file is empty!||ឯកសារទទេ!',
      });
    const sniffed = sniffFile(buffer);
    if (!sniffed)
      throw new UnsupportedMediaTypeException({
        statusCode: 415,
        code: 'FILE_TYPE_NOT_ALLOWED',
        message:
          'This file type is not allowed. Send an image, PDF, Office document, audio or video.||មិនអនុញ្ញាតប្រភេទឯកសារនេះទេ។ សូមផ្ញើរូបភាព PDF ឯកសារ Office សំឡេង ឬវីដេអូ។',
      });
    const type = refineMediaKind(sniffed, mimeType);
    await this.scan(buffer, uploaderId, type.mime);

    await this.initS3();

    let exists: boolean;
    try {
      exists = await this.s3Client.bucketExists(this.bucketName);
    } catch (error) {
      console.log(error);
      throw notConfigured(
        'STORAGE_UNAVAILABLE',
        'Error accessing S3 bucket!||កំហុសក្នុងការចូលប្រើ S3 bucket!',
      );
    }
    if (!exists)
      throw notConfigured(
        'STORAGE_BUCKET_MISSING',
        'The file storage bucket does not exist!||មិនមាន bucket សម្រាប់ផ្ទុកឯកសារទេ!',
      );

    // P0c: the path is the upload's proof (uploader, expiry, type); a message can use it only once, by this user
    const fileType = type.kind;
    const key = uploadProofKey(await this.settingService.getSecret());
    const path = signUploadPath(key, uploaderId, fileType, type.ext);

    try {
      await this.s3Client.putObject(
        this.bucketName,
        path,
        buffer,
        buffer.length,
        {
          'Content-Type': type.mime,
          'Content-Disposition': contentDisposition(type, originalName),
        },
      );
    } catch (error) {
      console.log(error);
      throw new InternalServerErrorException(
        'Failed to upload file!||បរាជ័យក្នុងការផ្ទុកឡើងឯកសារ!',
      );
    }

    return new UploadedAttachmentDto({
      file_url: path,
      file_type: fileType,
    });
  }
}
