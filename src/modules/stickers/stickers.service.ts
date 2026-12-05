import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { Prisma } from '../../../generated/prisma/client';
import { isUniqueConstraintViolation } from '../../common/utils/prisma-error.util';
import { chatRateLimiter } from '../../common/services/rate-limit/rate-limit';
import {
  type StickerRole,
  StickerRoleService,
} from '../../common/services/sticker-role/sticker-role.service';
import { chatPublicUrl } from '../../common/utils/file-ticket.util';
import { generateHash } from '../../common/utils/generate-hash.util';
import { PrismaService } from '../../core/services/prisma/prisma.service';
import { SettingService } from '../../core/services/setting/setting.service';
import { AttachmentsService } from '../attachments/attachments.service';
import type { MessageResponseDto } from '../messages/messages.model';
import { MessagesService } from '../messages/messages.service';
import {
  STICKER_IMAGE_MESSAGE,
  type StickerImage,
  StickerImageInvalid,
  readStickerImage,
} from './sticker-image';
import {
  BlockStickerDto,
  CreateStickerPackDto,
  STICKER_KEYWORDS_MAX,
  STICKER_PACKS_MAX,
  STICKERS_PER_PACK_MAX,
  SendStickerDto,
  UpdateStickerDto,
  UpdateStickerPackDto,
  cleanEmoji,
  cleanText,
  stickersEnabled,
} from './stickers.model';

type PackRow = Prisma.sticker_packsGetPayload<object>;
type StickerFull = Prisma.stickersGetPayload<object>;

const err = (status: number, code: string, message: string) =>
  new HttpException({ statusCode: status, code, message }, status);

/** The fields a PATCH set (for the audit line; never their values). */
const changed = (dto: object) =>
  Object.entries(dto)
    .filter(([, v]) => v !== undefined)
    .map(([k]) => k);

const NOT_FOUND = () =>
  new NotFoundException({
    statusCode: 404,
    code: 'STICKER_NOT_FOUND',
    message: 'Sticker not found!||រកមិនឃើញស្ទីគ័រទេ!',
  });

/**
 * Who changes stickers. A chat user (a string: the member routes, role asked from the api), or a web admin through
 * the api's trusted-client route (t3-platform-admin-officer, CEO Yes (b) 2026-12-05): id "web:<user id>", the role
 * the api decided from the web session, and the file-ticket viewer that may open that admin's pack images.
 */
export type StickerActor = { id: string; role?: StickerRole; viewer?: string };
type Who = string | StickerActor;
const actorOf = (who: Who): StickerActor =>
  typeof who === 'string' ? { id: who } : who;

/**
 * messages-tg-t3-stickers (CEO Yes T3; PM design OK 2026-12-05): OMS packs (platform super admin) and organization
 * packs (their owners/admins). Who is who comes from the api (StickerRoleService), checked here on every call; the
 * organization never comes from a client. Another organization's pack is the same 404 as a pack that does not exist.
 * A sticker message points at its sticker (messages.sticker_id); its content is the emoji. Nothing is hard-deleted.
 */
@Injectable()
export class StickersService {
  private readonly audit = new Logger('ChatStickerAudit');

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingService,
    private readonly roles: StickerRoleService,
    private readonly files: AttachmentsService,
    private readonly messages: MessagesService,
  ) {}

  /** CHAT_STICKERS=on, else every route is a 404. */
  assertOn() {
    if (!stickersEnabled()) throw new NotFoundException();
  }

  private log(event: string, actor: string, fields: Record<string, unknown>) {
    this.audit.log(JSON.stringify({ event, actor, ...fields }));
  }

  /** The api's answer (or the role the api gave with a web admin's call), else 503: admin actions fail closed. */
  private async adminRole(a: StickerActor): Promise<StickerRole> {
    const role = a.role ?? (await this.roles.get(a.id));
    if (!role)
      throw new ServiceUnavailableException({
        statusCode: 503,
        code: 'STICKER_ROLE_UNAVAILABLE',
        message:
          'Sticker management is not available right now. Please try again later!||មិនអាចគ្រប់គ្រងស្ទីគ័របានទេពេលនេះ។ សូមព្យាយាមម្ដងទៀតពេលក្រោយ!',
      });
    return role;
  }

  /** The image URL base for this actor's admin views (the ticket names its viewer). */
  private fileBase(a: StickerActor) {
    return this.settings.getFileBaseUrl(a.viewer ?? a.id);
  }

  private static manages(
    role: StickerRole,
    pack: Pick<PackRow, 'scope' | 'org_id'>,
  ) {
    return pack.scope === 'oms'
      ? role.platform_admin
      : role.org_admin && !!role.org_id && role.org_id === pack.org_id;
  }

  /** A pack this user manages, else 404 (never says whether it exists). */
  private async managedPack(a: StickerActor, packHash: string) {
    const role = await this.adminRole(a);
    const pack = await this.prisma.sticker_packs.findUnique({
      where: { hash: packHash },
    });
    if (!pack || !StickersService.manages(role, pack))
      throw new NotFoundException({
        statusCode: 404,
        code: 'STICKER_PACK_NOT_FOUND',
        message: 'Sticker pack not found!||រកមិនឃើញកញ្ចប់ស្ទីគ័រទេ!',
      });
    return { role, pack };
  }

  private adminStickerView(s: StickerFull, baseUrl: string) {
    return {
      hash: s.hash,
      emoji: s.emoji,
      keywords_km: s.keywords_km,
      keywords_en: s.keywords_en,
      width: s.width,
      height: s.height,
      size_bytes: s.size_bytes,
      mime: s.mime,
      sort: s.sort,
      archived: !!s.archived_at,
      blocked: !!s.blocked_at,
      url: s.blocked_at ? null : `${baseUrl}${s.file_path}`,
    };
  }

  private async adminPackView(pack: PackRow, baseUrl: string) {
    const stickers = await this.prisma.stickers.findMany({
      where: { pack_id: pack.id },
      orderBy: [{ sort: 'asc' }, { id: 'asc' }],
    });
    const cover = stickers.find((s) => s.id === pack.cover_sticker_id);
    return {
      hash: pack.hash,
      scope: pack.scope,
      name_km: pack.name_km,
      name_en: pack.name_en,
      sort: pack.sort,
      archived: !!pack.archived_at,
      cover_hash: cover?.hash ?? null,
      stickers: stickers.map((s) => this.adminStickerView(s, baseUrl)),
    };
  }

  // ---------- members: the picker and sending ----------

  /** GET v1/stickers: the packs this user may send from (OMS packs, and their organization's when the api says). */
  async list(userId: string) {
    this.assertOn();
    chatRateLimiter.assert('sticker_list', userId);
    const role = await this.roles.get(userId);
    const packs = await this.prisma.sticker_packs.findMany({
      where: {
        archived_at: null,
        OR: [
          { scope: 'oms' },
          ...(role?.org_id
            ? [{ scope: 'org' as const, org_id: role.org_id }]
            : []),
        ],
      },
      orderBy: [{ scope: 'asc' }, { sort: 'asc' }, { id: 'asc' }],
      include: {
        stickers: {
          where: { archived_at: null, blocked_at: null },
          orderBy: [{ sort: 'asc' }, { id: 'asc' }],
        },
      },
    });
    const baseUrl = await this.settings.getFileBaseUrl(userId);
    return {
      packs: packs
        .filter((p) => p.stickers.length)
        .map((p) => ({
          hash: p.hash,
          scope: p.scope,
          name_km: p.name_km,
          name_en: p.name_en,
          cover_hash:
            p.stickers.find((s) => s.id === p.cover_sticker_id)?.hash ??
            p.stickers[0].hash,
          stickers: p.stickers.map((s) => ({
            hash: s.hash,
            emoji: s.emoji,
            keywords_km: s.keywords_km,
            keywords_en: s.keywords_en,
            width: s.width,
            height: s.height,
            url: `${baseUrl}${s.file_path}`,
          })),
        })),
    };
  }

  /**
   * POST v1/conversations/:hash/sticker. The normal send path does the rest (membership, pending request, block,
   * topic, reply, the send budget, message:new). A sticker this user may not use is the same 400 as one that is gone.
   */
  async send(
    userId: string,
    conversationHash: string,
    dto: SendStickerDto,
  ): Promise<MessageResponseDto> {
    this.assertOn();
    chatRateLimiter.assert('sticker', userId);
    const s = await this.prisma.stickers.findUnique({
      where: { hash: dto.sticker_hash },
      include: { pack: true },
    });
    let usable = !!s && !s.archived_at && !s.blocked_at && !s.pack.archived_at;
    if (usable && s!.pack.scope === 'org') {
      const role = await this.roles.get(userId);
      usable = !!role?.org_id && role.org_id === s!.pack.org_id;
    }
    if (!usable)
      throw new BadRequestException({
        statusCode: 400,
        code: 'STICKER_UNAVAILABLE',
        message: 'This sticker is not available!||ស្ទីគ័រនេះមិនអាចប្រើបានទេ!',
      });
    return this.messages.sendMessage(
      userId,
      conversationHash,
      {
        content: s!.emoji,
        replied_message_hash: dto.replied_message_hash,
        topic_hash: dto.topic_hash,
        silent: dto.silent,
        link_preview: false,
      },
      { stickerId: s!.id },
    );
  }

  // ---------- managers ----------

  /** The packs this user manages: the OMS packs (platform super admin) or their organization's (owner/admin). */
  async adminList(who: Who) {
    this.assertOn();
    const a = actorOf(who);
    const userId = a.id;
    chatRateLimiter.assert('sticker_list', userId);
    const role = await this.adminRole(a);
    if (!role.platform_admin && !role.org_admin)
      throw new ForbiddenException({
        statusCode: 403,
        code: 'STICKER_ADMIN_ONLY',
        message:
          'Only an administrator can manage stickers!||មានតែអ្នកគ្រប់គ្រងទេដែលអាចគ្រប់គ្រងស្ទីគ័របាន!',
      });
    const packs = await this.prisma.sticker_packs.findMany({
      where: {
        OR: [
          ...(role.platform_admin ? [{ scope: 'oms' as const }] : []),
          ...(role.org_admin && role.org_id
            ? [{ scope: 'org' as const, org_id: role.org_id }]
            : []),
        ],
      },
      orderBy: [{ scope: 'asc' }, { sort: 'asc' }, { id: 'asc' }],
    });
    const baseUrl = await this.fileBase(a);
    return {
      role: {
        platform_admin: role.platform_admin,
        org_admin: role.org_admin,
      },
      packs: await Promise.all(
        packs.map((p) => this.adminPackView(p, baseUrl)),
      ),
    };
  }

  async createPack(who: Who, dto: CreateStickerPackDto) {
    this.assertOn();
    const a = actorOf(who);
    const userId = a.id;
    chatRateLimiter.assert('sticker_admin', userId);
    const role = await this.adminRole(a);
    const allowed =
      dto.scope === 'oms'
        ? role.platform_admin
        : role.org_admin && !!role.org_id;
    if (!allowed)
      throw new ForbiddenException({
        statusCode: 403,
        code: 'STICKER_ADMIN_ONLY',
        message:
          'Only an administrator can manage stickers!||មានតែអ្នកគ្រប់គ្រងទេដែលអាចគ្រប់គ្រងស្ទីគ័របាន!',
      });
    const orgId = dto.scope === 'org' ? role.org_id : null;
    const nameKm = cleanText(dto.name_km, 80);
    const nameEn = cleanText(dto.name_en, 80);
    if (!nameKm || !nameEn)
      throw err(
        400,
        'STICKER_PACK_NAME',
        'Give the pack a Khmer and an English name!||សូមដាក់ឈ្មោះកញ្ចប់ជាភាសាខ្មែរ និងអង់គ្លេស!',
      );
    const count = await this.prisma.sticker_packs.count({
      where: { scope: dto.scope, org_id: orgId },
    });
    if (count >= STICKER_PACKS_MAX)
      throw err(
        409,
        'STICKER_PACK_LIMIT',
        `At most ${STICKER_PACKS_MAX} sticker packs!||កញ្ចប់ស្ទីគ័រមិនលើសពី ${STICKER_PACKS_MAX}!`,
      );
    const pack = await this.prisma.sticker_packs.create({
      data: {
        hash: generateHash(),
        scope: dto.scope,
        org_id: orgId,
        name_km: nameKm,
        name_en: nameEn,
        sort: dto.sort ?? 0,
        created_by: userId,
      },
    });
    this.log('chat.sticker.pack_created', userId, {
      pack: pack.hash,
      scope: pack.scope,
      org: orgId,
    });
    return this.adminPackView(pack, await this.fileBase(a));
  }

  async updatePack(who: Who, packHash: string, dto: UpdateStickerPackDto) {
    this.assertOn();
    const a = actorOf(who);
    const userId = a.id;
    chatRateLimiter.assert('sticker_admin', userId);
    const { pack } = await this.managedPack(a, packHash);
    const data: Prisma.sticker_packsUpdateInput = { updated_by: userId };
    if (dto.name_km !== undefined) {
      const v = cleanText(dto.name_km, 80);
      if (!v)
        throw err(
          400,
          'STICKER_PACK_NAME',
          'Give the pack a Khmer and an English name!||សូមដាក់ឈ្មោះកញ្ចប់ជាភាសាខ្មែរ និងអង់គ្លេស!',
        );
      data.name_km = v;
    }
    if (dto.name_en !== undefined) {
      const v = cleanText(dto.name_en, 80);
      if (!v)
        throw err(
          400,
          'STICKER_PACK_NAME',
          'Give the pack a Khmer and an English name!||សូមដាក់ឈ្មោះកញ្ចប់ជាភាសាខ្មែរ និងអង់គ្លេស!',
        );
      data.name_en = v;
    }
    if (dto.sort !== undefined) data.sort = dto.sort;
    if (dto.archived !== undefined)
      data.archived_at = dto.archived ? (pack.archived_at ?? new Date()) : null;
    if (dto.cover_sticker_hash !== undefined) {
      const cover = await this.prisma.stickers.findFirst({
        where: { hash: dto.cover_sticker_hash, pack_id: pack.id },
        select: { id: true },
      });
      if (!cover) throw NOT_FOUND();
      data.cover_sticker_id = cover.id;
    }
    const updated = await this.prisma.sticker_packs.update({
      where: { id: pack.id },
      data,
    });
    this.log('chat.sticker.pack_updated', userId, {
      pack: pack.hash,
      fields: changed(dto),
    });
    return this.adminPackView(updated, await this.fileBase(a));
  }

  /** POST .../stickers (multipart "file" + emoji, keywords_km, keywords_en, sort). */
  async addSticker(
    who: Who,
    packHash: string,
    file: { buffer: Buffer } | undefined,
    fields: Record<string, unknown>,
  ) {
    this.assertOn();
    const a = actorOf(who);
    const userId = a.id;
    chatRateLimiter.assert('sticker_admin', userId);
    if (!chatPublicUrl())
      throw new ServiceUnavailableException({
        statusCode: 503,
        code: 'STICKERS_NEED_FILE_ROUTE',
        message:
          'Stickers need chat to serve its own files (CHAT_PUBLIC_URL)!||ស្ទីគ័រត្រូវការឲ្យ chat បម្រើឯកសារដោយខ្លួនឯង (CHAT_PUBLIC_URL)!',
      });
    const { pack } = await this.managedPack(a, packHash);
    if (pack.archived_at)
      throw err(
        400,
        'STICKER_PACK_ARCHIVED',
        'This pack is archived!||កញ្ចប់នេះត្រូវបានរក្សាទុកក្នុងបណ្ណសារ!',
      );
    const emoji = cleanEmoji(fields.emoji);
    if (!emoji)
      throw err(
        400,
        'STICKER_EMOJI',
        'Choose one emoji for the sticker!||សូមជ្រើសរើសអារម្មណ៍មួយសម្រាប់ស្ទីគ័រ!',
      );
    const kw = (v: unknown) =>
      v === undefined || v === null || v === ''
        ? null
        : cleanText(v, STICKER_KEYWORDS_MAX);
    const keywordsKm = kw(fields.keywords_km);
    const keywordsEn = kw(fields.keywords_en);
    if (
      (fields.keywords_km && !keywordsKm) ||
      (fields.keywords_en && !keywordsEn)
    )
      throw err(
        400,
        'STICKER_KEYWORDS',
        `Keywords: at most ${STICKER_KEYWORDS_MAX} characters, plain text!||ពាក្យគន្លឹះ៖ មិនលើស ${STICKER_KEYWORDS_MAX} តួអក្សរ អត្ថបទធម្មតា!`,
      );
    const sortRaw = fields.sort;
    const sort = sortRaw === undefined || sortRaw === '' ? 0 : Number(sortRaw);
    if (!Number.isInteger(sort) || sort < 0 || sort > 9999)
      throw err(
        400,
        'STICKER_SORT',
        'The order is a whole number 0 to 9999!||លំដាប់ជាចំនួនគត់ពី 0 ដល់ 9999!',
      );
    if (!file?.buffer?.length)
      throw err(400, 'STICKER_TYPE', STICKER_IMAGE_MESSAGE.STICKER_TYPE);
    let img: StickerImage;
    try {
      img = readStickerImage(file.buffer);
    } catch (e) {
      if (e instanceof StickerImageInvalid)
        throw err(
          e.code === 'STICKER_TYPE' ? 415 : 400,
          e.code,
          STICKER_IMAGE_MESSAGE[e.code],
        );
      throw e;
    }
    const count = await this.prisma.stickers.count({
      where: { pack_id: pack.id },
    });
    if (count >= STICKERS_PER_PACK_MAX)
      throw err(
        409,
        'STICKER_LIMIT',
        `At most ${STICKERS_PER_PACK_MAX} stickers in a pack!||ស្ទីគ័រក្នុងកញ្ចប់មិនលើស ${STICKERS_PER_PACK_MAX}!`,
      );
    const sha256 = createHash('sha256').update(img.bytes).digest('hex');
    const dup = () =>
      err(
        409,
        'STICKER_DUPLICATE',
        'This sticker is already in the pack!||ស្ទីគ័រនេះមានក្នុងកញ្ចប់រួចហើយ!',
      );
    if (
      await this.prisma.stickers.findFirst({
        where: { pack_id: pack.id, sha256 },
        select: { id: true },
      })
    )
      throw dup();
    const path = await this.files.storeSticker(
      img.bytes,
      img.mime,
      img.ext,
      userId,
    );
    let created: StickerFull;
    try {
      created = await this.prisma.stickers.create({
        data: {
          hash: generateHash(),
          pack_id: pack.id,
          file_path: path,
          mime: img.mime,
          width: img.width,
          height: img.height,
          size_bytes: img.bytes.length,
          sha256,
          emoji,
          keywords_km: keywordsKm,
          keywords_en: keywordsEn,
          sort,
          created_by: userId,
        },
      });
    } catch (e) {
      if (isUniqueConstraintViolation(e)) throw dup();
      throw e;
    }
    if (!pack.cover_sticker_id)
      await this.prisma.sticker_packs.updateMany({
        where: { id: pack.id, cover_sticker_id: null },
        data: { cover_sticker_id: created.id },
      });
    this.log('chat.sticker.added', userId, {
      pack: pack.hash,
      sticker: created.hash,
      sha256,
      size: img.bytes.length,
      type: img.mime,
    });
    return this.adminStickerView(created, await this.fileBase(a));
  }

  private async managedSticker(
    a: StickerActor,
    packHash: string,
    stickerHash: string,
  ) {
    const { role, pack } = await this.managedPack(a, packHash);
    const sticker = await this.prisma.stickers.findFirst({
      where: { hash: stickerHash, pack_id: pack.id },
    });
    if (!sticker) throw NOT_FOUND();
    return { role, pack, sticker };
  }

  async updateSticker(
    who: Who,
    packHash: string,
    stickerHash: string,
    dto: UpdateStickerDto,
  ) {
    this.assertOn();
    const a = actorOf(who);
    const userId = a.id;
    chatRateLimiter.assert('sticker_admin', userId);
    const { pack, sticker } = await this.managedSticker(
      a,
      packHash,
      stickerHash,
    );
    const data: Prisma.stickersUpdateInput = {};
    if (dto.emoji !== undefined) {
      const e = cleanEmoji(dto.emoji);
      if (!e)
        throw err(
          400,
          'STICKER_EMOJI',
          'Choose one emoji for the sticker!||សូមជ្រើសរើសអារម្មណ៍មួយសម្រាប់ស្ទីគ័រ!',
        );
      data.emoji = e;
    }
    for (const k of ['keywords_km', 'keywords_en'] as const) {
      if (dto[k] === undefined) continue;
      const v = dto[k] === '' ? null : cleanText(dto[k], STICKER_KEYWORDS_MAX);
      if (dto[k] !== '' && !v)
        throw err(
          400,
          'STICKER_KEYWORDS',
          `Keywords: at most ${STICKER_KEYWORDS_MAX} characters, plain text!||ពាក្យគន្លឹះ៖ មិនលើស ${STICKER_KEYWORDS_MAX} តួអក្សរ អត្ថបទធម្មតា!`,
        );
      data[k] = v;
    }
    if (dto.sort !== undefined) data.sort = dto.sort;
    if (dto.archived !== undefined)
      data.archived_at = dto.archived
        ? (sticker.archived_at ?? new Date())
        : null;
    const updated = await this.prisma.stickers.update({
      where: { id: sticker.id },
      data,
    });
    this.log('chat.sticker.updated', userId, {
      pack: pack.hash,
      sticker: sticker.hash,
      fields: changed(dto),
    });
    return this.adminStickerView(updated, await this.fileBase(a));
  }

  /** Take a sticker down (or restore it): the platform super admin only, on any pack. */
  async blockSticker(
    who: Who,
    packHash: string,
    stickerHash: string,
    dto: BlockStickerDto,
  ) {
    this.assertOn();
    const a = actorOf(who);
    const userId = a.id;
    chatRateLimiter.assert('sticker_admin', userId);
    const role = await this.adminRole(a);
    const pack = role.platform_admin
      ? await this.prisma.sticker_packs.findUnique({
          where: { hash: packHash },
        })
      : null;
    const sticker = pack
      ? await this.prisma.stickers.findFirst({
          where: { hash: stickerHash, pack_id: pack.id },
        })
      : null;
    if (!pack || !sticker) throw NOT_FOUND();
    const updated = await this.prisma.stickers.update({
      where: { id: sticker.id },
      data: {
        blocked_at: dto.blocked ? (sticker.blocked_at ?? new Date()) : null,
      },
    });
    this.log(
      dto.blocked ? 'chat.sticker.blocked' : 'chat.sticker.unblocked',
      userId,
      {
        pack: pack.hash,
        sticker: sticker.hash,
        scope: pack.scope,
        org: pack.org_id,
      },
    );
    return this.adminStickerView(updated, await this.fileBase(a));
  }
}
