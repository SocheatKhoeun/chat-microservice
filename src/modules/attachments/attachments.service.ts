import {
  BadRequestException,
  Injectable,
  Optional,
  NotFoundException,
  InternalServerErrorException,
  Logger,
  ServiceUnavailableException,
  UnprocessableEntityException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import type { Readable } from 'node:stream';
import { Client as MinioClient } from 'minio';
import { PrismaService } from '../../core/services/prisma/prisma.service';
import {
  FILE_HEADER_LEN,
  META_DISPOSITION,
  META_KEY,
  META_MIME,
  META_SIZE,
  OpenFileStream,
  type PlainRange,
  fileKey,
  parseHeader,
  parseRange,
  sealFile,
  sealedRange,
} from '../../common/utils/file-crypto';
import {
  SERVED_PATH_RE,
  chatPublicUrl,
  fileTicketKey,
  readFileTicket,
} from '../../common/utils/file-ticket.util';
import {
  messageKeyId,
  messageKeyring,
} from '../../common/utils/message-keyring';
import {
  SettingService,
  notConfigured,
} from '../../core/services/setting/setting.service';
import { UploadedAttachmentDto } from './attachments.model';
import {
  contentDisposition,
  refineMediaKind,
  sniffFile,
  uploadedName,
} from './file-sniff';
import {
  signUploadPath,
  uploadProofKey,
  verifyUploadPath,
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
import {
  PdfThumbnailer,
  THUMB_MAX_H,
  THUMB_MAX_W,
  THUMB_MIME,
} from './pdf-thumb';
import { thumbBase, thumbPathFor } from './thumb-path';
import { StickerRoleService } from '../../common/services/sticker-role/sticker-role.service';
import { adminViewer } from '../stickers/sticker-admin-actor';
import { FileSessionGate } from '../../common/services/session-check/file-session-gate';
import { SessionCheckService } from '../../common/services/session-check/session-check.service';

/** T3: the storage folder of sticker images (served only through the viewer-ticket route, never the bucket URL). */
export const STICKER_FOLDER = '/stickers/';

/** C4: the thumbnail's size rides in its object metadata (read back on send). */
const META_THUMB_W = 'chat-w';
const META_THUMB_H = 'chat-h';

export type StoredThumb = { thumb_url: string; width: number; height: number };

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

  private readonly fileLog = new Logger('ChatFiles');

  /** C4: page-1 previews of PDFs (worker thread, bounded). Specs replace it. */
  thumbnailer: Pick<PdfThumbnailer, 'render'> = new PdfThumbnailer();

  constructor(
    private readonly settingService: SettingService,
    private readonly prisma: PrismaService,
    /** T3: who may open a sticker of an organization's pack (absent = OMS packs and stickers in own chats only) */
    @Optional() private readonly stickerRoles?: StickerRoleService,
    /** chat-file-links: is the session a ticket was made in still live (absent = a gate of its own) */
    @Optional() sessionGate?: FileSessionGate,
  ) {
    this.gate = sessionGate;
  }

  private gate?: Pick<FileSessionGate, 'live'>;
  /**
   * chat-file-links: every open of a user's ticket asks whether its OMS session is still live (60 s per sid).
   * Without an injected gate one is made at the first open (not at start-up: it would log the missing check URL
   * for every service that never serves a file).
   */
  get sessionGate(): Pick<FileSessionGate, 'live'> {
    return (this.gate ??= new FileSessionGate(new SessionCheckService()));
  }
  set sessionGate(g: Pick<FileSessionGate, 'live'>) {
    this.gate = g;
  }

  /**
   * P1d: new files are stored encrypted when this host has a keyring (CHAT_MESSAGE_KEYS_FILE) and serves files
   * itself (CHAT_PUBLIC_URL); otherwise as before. Specs replace it.
   */
  encryptFiles = (() => {
    const kr = messageKeyring();
    return kr && chatPublicUrl() ? kr : null;
  })();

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

    // C4: the preview renders while the file is stored; it never holds up or fails the upload
    const thumbing =
      type.mime === 'application/pdf'
        ? this.thumbnailer.render(buffer).catch(() => null)
        : null;
    try {
      await this.store(
        path,
        buffer,
        type.mime,
        contentDisposition(type, uploadedName(originalName)),
      );
    } catch (error) {
      console.log(error);
      throw new InternalServerErrorException(
        'Failed to upload file!||បរាជ័យក្នុងការផ្ទុកឡើងឯកសារ!',
      );
    }
    const thumb = await this.storeThumb(path, await thumbing);

    return new UploadedAttachmentDto({
      file_url: path,
      file_type: fileType,
      ...(thumb ?? {}),
    });
  }

  /**
   * T3: stores a checked sticker image (StickersService has already read it and removed its metadata). The same
   * virus scan as every upload (fail closed) and the same sealing; a random path in the stickers folder.
   */
  async storeSticker(
    bytes: Buffer,
    mime: string,
    ext: string,
    uploaderId: string,
  ): Promise<string> {
    await this.scan(bytes, uploaderId, mime);
    await this.initS3();
    let exists: boolean;
    try {
      exists = await this.s3Client.bucketExists(this.bucketName);
    } catch {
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
    // hex: the name starts with a letter or digit, like every other served file (t3-stickers S4)
    const path = `${STICKER_FOLDER}${randomBytes(18).toString('hex')}.${ext}`;
    try {
      await this.store(path, bytes, mime, 'inline');
    } catch (error) {
      this.fileLog.warn(
        JSON.stringify({
          event: 'chat.sticker.store_failed',
          error: (error instanceof Error ? error.name : 'error').slice(0, 40),
        }),
      );
      throw new InternalServerErrorException(
        'Failed to upload file!||បរាជ័យក្នុងការផ្ទុកឡើងឯកសារ!',
      );
    }
    return path;
  }

  /**
   * T3: may this viewer open this sticker image? Never when it is taken down (blocked). An OMS pack: any chat user.
   * An organization's pack: a user of that organization (the api says which), or a member of a conversation where the
   * sticker was sent (a forwarded sticker still shows). Anything else is the same 404 as a file that does not exist,
   * so another organization's pack cannot be found by guessing.
   */
  private async mayOpenSticker(
    viewerId: string,
    path: string,
  ): Promise<boolean> {
    const sticker = await this.prisma.stickers.findFirst({
      where: { file_path: path },
      select: {
        id: true,
        blocked_at: true,
        pack: { select: { scope: true, org_id: true } },
      },
    });
    if (!sticker || sticker.blocked_at) return false;
    if (sticker.pack.scope === 'oms') return true;
    // t3-platform-admin-officer: a web admin's ticket (made by chat for the api's admin route) opens its own org's packs
    const admin = adminViewer(viewerId);
    if (admin)
      return admin.scope === 'org' && admin.org === sticker.pack.org_id;
    const role = await this.stickerRoles?.get(viewerId);
    if (role?.org_id && role.org_id === sticker.pack.org_id) return true;
    const sent = await this.prisma.messages.findFirst({
      where: {
        sticker_id: sticker.id,
        deleted_at: null,
        conversation: {
          members: { some: { user_id: viewerId, left_at: null } },
        },
      },
      select: { id: true },
    });
    return !!sent;
  }

  /** One object into the bucket: sealed when this host encrypts files (P1d), else as it is. */
  private async store(
    path: string,
    bytes: Buffer,
    mime: string,
    disposition: string,
    extra: Record<string, string> = {},
  ) {
    if (this.encryptFiles) {
      // P1d: the bucket only ever sees ciphertext; type, name and size ride in metadata for chat's own download
      const sealed = sealFile(bytes, this.encryptFiles);
      await this.s3Client.putObject(
        this.bucketName,
        path,
        sealed.body,
        sealed.size,
        {
          'Content-Type': 'application/octet-stream',
          [META_KEY]: sealed.wrappedKey,
          [META_SIZE]: String(bytes.length),
          [META_MIME]: mime,
          [META_DISPOSITION]: disposition,
          ...extra,
        },
      );
    } else
      await this.s3Client.putObject(
        this.bucketName,
        path,
        bytes,
        bytes.length,
        {
          'Content-Type': mime,
          'Content-Disposition': disposition,
          ...extra,
        },
      );
  }

  /** C4: stores a rendered preview next to its file (sealed like the file). A failure only means no preview. */
  private async storeThumb(
    filePath: string,
    thumb: { width: number; height: number; image: Buffer } | null,
  ): Promise<StoredThumb | null> {
    if (!thumb) return null;
    const thumbPath = thumbPathFor(filePath);
    try {
      await this.store(thumbPath, thumb.image, THUMB_MIME, 'inline', {
        [META_THUMB_W]: String(thumb.width),
        [META_THUMB_H]: String(thumb.height),
      });
    } catch (e) {
      this.fileLog.warn(
        JSON.stringify({
          event: 'chat.thumb.store_failed',
          error: (e instanceof Error ? e.name : 'error').slice(0, 40),
        }),
      );
      return null;
    }
    return { thumb_url: thumbPath, width: thumb.width, height: thumb.height };
  }

  /**
   * C4, on send: the stored preview of this uploaded PDF and its size, read from storage (never from the client).
   * Null when there is none or storage cannot say.
   */
  async thumbFor(filePath: string): Promise<StoredThumb | null> {
    if (!filePath.endsWith('.pdf')) return null;
    const thumbPath = thumbPathFor(filePath);
    try {
      await this.initS3();
      const st = await this.s3Client.statObject(this.bucketName, thumbPath);
      const meta = st.metaData as Record<string, string | undefined>;
      const width = Number(meta[META_THUMB_W]);
      const height = Number(meta[META_THUMB_H]);
      const ok = (n: number, max: number) =>
        Number.isInteger(n) && n >= 1 && n <= max;
      if (!ok(width, THUMB_MAX_W) || !ok(height, THUMB_MAX_H)) return null;
      return { thumb_url: thumbPath, width, height };
    } catch {
      return null;
    }
  }

  /**
   * P1d: may this viewer open this stored file now? Its own upload (the signed path names the uploader), or a file in
   * a message that is not deleted, in a conversation the viewer has not left. Checked on every open.
   * chat-avatar-members-mayopen: also the photo of a conversation the viewer is an active member of (avatar_url holds
   * the uploader's signed path; before, only the uploader could open the group photo).
   */
  /**
   * T4: remove stored objects (an expired message's files and previews). The wrapped file key rides in the object's
   * metadata, so removing the object shreds its key too. S3 delete is idempotent: a missing object is removed.
   * Answers which paths are gone; a storage error (or no storage configured) leaves a path for the next try.
   */
  async removeStored(
    paths: string[],
  ): Promise<{ removed: string[]; failed: string[] }> {
    const removed: string[] = [];
    const failed: string[] = [];
    if (!paths.length) return { removed, failed };
    try {
      await this.initS3();
    } catch {
      return { removed, failed: [...paths] };
    }
    for (const path of paths) {
      try {
        await this.s3Client.removeObject(this.bucketName, path);
        removed.push(path);
      } catch (e) {
        const code = (e as { code?: string })?.code;
        if (code === 'NoSuchKey' || code === 'NotFound') removed.push(path);
        else failed.push(path);
      }
    }
    return { removed, failed };
  }

  async mayOpen(viewerId: string, servedPath: string): Promise<boolean> {
    // T3: a sticker follows its pack's rules only (never an upload proof or an attachment row)
    if (servedPath.startsWith(STICKER_FOLDER))
      return this.mayOpenSticker(viewerId, servedPath);
    // C4: a thumbnail opens exactly when its file does
    const path = thumbBase(servedPath) ?? servedPath;
    const own = verifyUploadPath(
      uploadProofKey(await this.settingService.getSecret()),
      viewerId,
      path,
    );
    if (own.ok || own.code === 'ATTACHMENT_EXPIRED') return true;
    const hit = await this.prisma.message_attachments.findFirst({
      where: {
        file_url: path,
        message: {
          deleted_at: null,
          conversation: {
            members: { some: { user_id: viewerId, left_at: null } },
          },
        },
      },
      select: { id: true },
    });
    if (hit) return true;
    const avatarOf = await this.prisma.conversation_members.findFirst({
      where: {
        user_id: viewerId,
        left_at: null,
        conversation: { avatar_url: path },
      },
      select: { id: true },
    });
    return !!avatarOf;
  }

  /**
   * P1d download: GET v1/attachments/f/<ticket>/<path>. Every refusal is the same 404, so a guess learns nothing.
   * Encrypted objects are decrypted segment by segment as they stream (Range for seeking); older plain objects are
   * streamed as they are.
   */
  async open(
    ticket: string,
    path: string,
    rangeHeader: string | undefined,
    ifNoneMatch?: string,
  ): Promise<OpenedFile> {
    const notFound = () =>
      new NotFoundException({
        statusCode: 404,
        code: 'FILE_NOT_FOUND',
        message: 'File not found!||រកមិនឃើញឯកសារទេ!',
      });
    const t = readFileTicket(
      fileTicketKey(await this.settingService.getSecret()),
      ticket,
    );
    const viewer = t?.viewer;
    if (!t || !viewer || !SERVED_PATH_RE.test(path)) throw notFound();
    // chat-file-links: the address stops when the session it was made in ends. A sticker admin ticket has no chat
    // session (the api checked the web session when it asked) and opens only the packs that role manages.
    if (!adminViewer(viewer) && !(await this.sessionGate.live(viewer, t.sid))) {
      this.fileLog.warn(
        JSON.stringify({ event: 'chat.file.session_ended', user: viewer }),
      );
      throw notFound();
    }
    if (!(await this.mayOpen(viewer, path))) {
      this.fileLog.warn(
        JSON.stringify({
          event: 'chat.file.denied',
          user: viewer,
          folder: path.split('/')[1],
        }),
      );
      throw notFound();
    }
    await this.initS3();
    let stat: Awaited<ReturnType<MinioClient['statObject']>>;
    try {
      stat = await this.s3Client.statObject(this.bucketName, path);
    } catch {
      throw notFound();
    }
    const meta = stat.metaData as Record<string, string | undefined>;
    const wrapped = meta[META_KEY];
    const size = wrapped ? Number(meta[META_SIZE]) : stat.size;
    if (!Number.isSafeInteger(size) || size < 1) throw notFound();
    // chat-file-links: "private, no-cache" + ETag (as the web's signed file links, dev-merge-web decision 1): the browser
    // keeps a copy but asks every time, so the checks above run on every view and the next account in the same browser
    // never gets this one's file from disk cache; a match is a 304 without reading the object.
    const etag = fileEtag(path, size, stat.etag, wrapped);
    if (etagMatches(ifNoneMatch, etag))
      return {
        status: 304,
        size,
        headers: { ETag: etag, 'Cache-Control': FILE_CACHE_CONTROL },
        body: null,
      };
    const range = parseRange(rangeHeader, size);
    if (range === 'bad') return { status: 416, size, headers: {}, body: null };
    const r: PlainRange = range ?? { start: 0, end: size - 1 };
    const headers: Record<string, string> = {
      'Content-Type':
        (wrapped ? meta[META_MIME] : meta['content-type']) ??
        'application/octet-stream',
      'Content-Disposition':
        (wrapped ? meta[META_DISPOSITION] : meta['content-disposition']) ??
        'attachment',
      'Content-Length': String(r.end - r.start + 1),
      'Accept-Ranges': 'bytes',
      'Cache-Control': FILE_CACHE_CONTROL,
      ETag: etag,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Referrer-Policy': 'no-referrer',
    };
    if (range) headers['Content-Range'] = `bytes ${r.start}-${r.end}/${size}`;
    const status = range ? 206 : 200;

    if (!wrapped) {
      const body = await this.s3Client.getPartialObject(
        this.bucketName,
        path,
        r.start,
        r.end - r.start + 1,
      );
      return { status, size, headers, body };
    }
    let key: Buffer;
    try {
      key = fileKey(wrapped, messageKeyring());
    } catch (e) {
      this.fileLog.error(
        JSON.stringify({
          event: 'chat.file.key_unavailable',
          keyId: messageKeyId(wrapped) ?? 'malformed',
          reason: e instanceof Error ? e.message : 'error',
        }),
      );
      throw new ServiceUnavailableException({
        statusCode: 503,
        code: 'FILE_KEY_UNAVAILABLE',
        message:
          'This file cannot be opened right now.||មិនអាចបើកឯកសារនេះបានទេពេលនេះ។',
      });
    }
    const headStream = await this.s3Client.getPartialObject(
      this.bucketName,
      path,
      0,
      FILE_HEADER_LEN,
    );
    const head: Buffer[] = [];
    for await (const c of headStream) head.push(c as Buffer);
    const h = parseHeader(Buffer.concat(head));
    const sr = sealedRange(r, size, h.segment);
    const sealed = await this.s3Client.getPartialObject(
      this.bucketName,
      path,
      sr.offset,
      sr.length,
    );
    const body = sealed.pipe(
      new OpenFileStream(key, h, size, sr.first, sr.last, r),
    );
    sealed.on('error', (e) => body.destroy(e));
    return { status, size, headers, body };
  }
}

export const FILE_CACHE_CONTROL = 'private, no-cache';

/** A weak ETag of the stored object (path, size, the store's etag, the wrapped key): never the key or a content hash. */
export function fileEtag(
  path: string,
  size: number,
  storeEtag: string | undefined,
  wrapped: string | undefined,
): string {
  const h = createHash('sha256')
    .update([path, String(size), storeEtag ?? '', wrapped ?? ''].join('\n'))
    .digest('base64url')
    .slice(0, 32);
  return `W/"${h}"`;
}

/** True when If-None-Match names this ETag (a list, "*", weak or strong form). */
export function etagMatches(ifNoneMatch: unknown, etag: string): boolean {
  if (typeof ifNoneMatch !== 'string' || !ifNoneMatch) return false;
  return ifNoneMatch
    .split(',')
    .map((v) => v.trim())
    .some((v) => v === '*' || v === etag || `W/${v}` === etag);
}

export interface OpenedFile {
  status: 200 | 206 | 304 | 416;
  size: number;
  headers: Record<string, string>;
  body: Readable | null;
}
