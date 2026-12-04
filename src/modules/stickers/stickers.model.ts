import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

/** messages-tg-t3-stickers: limits (v1). */
export const STICKER_PACKS_MAX = 50; // per organization, and for the OMS packs
export const STICKERS_PER_PACK_MAX = 120;
export const STICKER_NAME_MAX = 80;
export const STICKER_KEYWORDS_MAX = 200;
export const STICKER_EMOJI_MAX = 16;

/** CHAT_STICKERS=on turns stickers on (routes, sends); anything else = 404 and STICKERS_OFF. Default off. */
export const stickersEnabled = (
  env: NodeJS.ProcessEnv = process.env,
): boolean => env.CHAT_STICKERS?.trim().toLowerCase() === 'on';

/** Control and bidi characters and the BOM (never in a name or keyword). Zero-width space and ZWNJ stay: Khmer
 * typing uses them between words. */
const UNSAFE =
  // eslint-disable-next-line no-control-regex -- refusing control characters is the point
  /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;

/** One emoji (a ZWJ sequence or a flag counts as one), 1..16 UTF-16 units; no letters or digits. */
export const EMOJI_RE =
  /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|\p{Emoji_Modifier}|\u200d|\ufe0f|\u20e3)+$/u;

export function cleanText(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null;
  const t = v.normalize('NFC').trim().replace(/\s+/g, ' ');
  if (!t || t.length > max || UNSAFE.test(t)) return null;
  return t;
}

export function cleanEmoji(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  if (!t || t.length > STICKER_EMOJI_MAX || !EMOJI_RE.test(t)) return null;
  return t;
}

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;
const HASH = /^[A-Za-z0-9_-]{1,32}$/;
const SAFE_TEXT =
  // eslint-disable-next-line no-control-regex -- refusing control characters is the point
  /^[^\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]*$/;

export class SendStickerDto {
  @ApiProperty({ description: 'The sticker to send.' })
  @IsString()
  @Matches(HASH)
  sticker_hash!: string;

  @ApiPropertyOptional({ description: 'Reply to this message.' })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  replied_message_hash?: string;

  @ApiPropertyOptional({ description: 'The topic (groups with topics).' })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  topic_hash?: string;

  @ApiPropertyOptional({ description: 'Send without a sound.' })
  @IsOptional()
  @IsBoolean()
  silent?: boolean;
}

export class CreateStickerPackDto {
  @ApiProperty({
    enum: ['oms', 'org'],
    description:
      'oms: the platform super admin only. org: an owner/admin of your own organization (the organization is never sent).',
  })
  @IsIn(['oms', 'org'])
  scope!: 'oms' | 'org';

  @ApiProperty({ description: 'Khmer name, 1..80 characters.' })
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(STICKER_NAME_MAX)
  @Matches(SAFE_TEXT)
  name_km!: string;

  @ApiProperty({ description: 'English name, 1..80 characters.' })
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(STICKER_NAME_MAX)
  @Matches(SAFE_TEXT)
  name_en!: string;

  @ApiPropertyOptional({ description: 'Order in the picker (0..9999).' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(9999)
  sort?: number;
}

export class UpdateStickerPackDto {
  @ApiPropertyOptional()
  @IsOptional()
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(STICKER_NAME_MAX)
  @Matches(SAFE_TEXT)
  name_km?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(STICKER_NAME_MAX)
  @Matches(SAFE_TEXT)
  name_en?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(9999)
  sort?: number;

  @ApiPropertyOptional({
    description:
      'true = hidden from the picker (old messages still show its stickers).',
  })
  @IsOptional()
  @IsBoolean()
  archived?: boolean;

  @ApiPropertyOptional({
    description: 'A sticker of this pack shown as its cover.',
  })
  @IsOptional()
  @IsString()
  @Matches(HASH)
  cover_sticker_hash?: string;
}

export class UpdateStickerDto {
  @ApiPropertyOptional({ description: 'One emoji.' })
  @IsOptional()
  @IsString()
  @MaxLength(STICKER_EMOJI_MAX)
  emoji?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(STICKER_KEYWORDS_MAX)
  keywords_km?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(STICKER_KEYWORDS_MAX)
  keywords_en?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(9999)
  sort?: number;

  @ApiPropertyOptional({
    description: 'true = can no longer be sent (old messages still show it).',
  })
  @IsOptional()
  @IsBoolean()
  archived?: boolean;
}

export class BlockStickerDto {
  @ApiProperty({
    description:
      'true = taken down (the image is no longer served anywhere); false = restored.',
  })
  @IsBoolean()
  blocked!: boolean;
}
