import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { MessageResponseDto } from '../messages/messages.model';

/** P2 Drafts: the longest draft kept (same order as a message). */
export const DRAFT_MAX = 4096;
/** P2: the draft preview in GET v1/drafts and draft:updated. */
export const DRAFT_PREVIEW_MAX = 100;
/** P2: drafts listed at once (one per conversation/topic). */
export const DRAFTS_LIST_MAX = 500;

const HASH_RE = /^[A-Za-z0-9_-]{1,64}$/;

export class SavedListQueryDto {
  @ApiPropertyOptional({
    description: 'Return saves older than this saved_id (cursor paging).',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  cursor?: number;

  @ApiPropertyOptional({ default: 20, maximum: 50 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit?: number;
}

export class SavedItemDto {
  @ApiProperty({ description: 'Pass as `cursor` for older saves.' })
  saved_id: number;

  @ApiProperty()
  saved_at: Date;

  @ApiProperty()
  conversation_hash: string;

  @ApiProperty({ type: MessageResponseDto })
  message: MessageResponseDto;

  constructor(input: SavedItemDto) {
    Object.assign(this, input);
  }
}

export class SavedListResponseDto {
  @ApiProperty({ type: [SavedItemDto] })
  data: SavedItemDto[];

  @ApiPropertyOptional({ type: Number, nullable: true })
  next_cursor: number | null;

  constructor(input: SavedListResponseDto) {
    Object.assign(this, input);
  }
}

export class SaveResultDto {
  @ApiProperty()
  saved: boolean;

  @ApiProperty()
  message_hash: string;
}

export class DraftTopicQueryDto {
  @ApiPropertyOptional({
    description: 'The topic the draft belongs to; omit or "general" for none.',
  })
  @IsOptional()
  @IsString()
  @Matches(HASH_RE)
  topic_hash?: string;
}

export class PutDraftDto extends DraftTopicQueryDto {
  @ApiProperty({
    description: `Draft text (at most ${DRAFT_MAX} characters). Empty or blank deletes the draft.`,
    maxLength: DRAFT_MAX,
  })
  @IsString()
  @MaxLength(DRAFT_MAX)
  text!: string;

  @ApiPropertyOptional({ description: 'The message this draft replies to.' })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @Matches(HASH_RE)
  reply_to_message_hash?: string;
}

export class DraftDto {
  @ApiProperty()
  conversation_hash: string;

  @ApiPropertyOptional({ type: String, nullable: true })
  topic_hash: string | null;

  @ApiProperty({ description: 'The full draft text.' })
  text: string;

  @ApiPropertyOptional({ type: String, nullable: true })
  reply_to_message_hash: string | null;

  @ApiProperty()
  updated_at: Date;

  constructor(input: DraftDto) {
    Object.assign(this, input);
  }
}

export class DraftSummaryDto {
  @ApiProperty()
  conversation_hash: string;

  @ApiPropertyOptional({ type: String, nullable: true })
  topic_hash: string | null;

  @ApiProperty({
    description: `The first ${DRAFT_PREVIEW_MAX} characters, for "Draft: …" in the list.`,
  })
  preview: string;

  @ApiPropertyOptional({ type: String, nullable: true })
  reply_to_message_hash: string | null;

  @ApiProperty()
  updated_at: Date;

  constructor(input: DraftSummaryDto) {
    Object.assign(this, input);
  }
}

export class DraftListResponseDto {
  @ApiProperty({ type: [DraftSummaryDto] })
  data: DraftSummaryDto[];

  constructor(data: DraftSummaryDto[]) {
    this.data = data;
  }
}

/** Cuts by code point so a Khmer cluster or emoji is never split into a broken surrogate. */
export function draftPreview(text: string): string {
  const chars = Array.from(text);
  return chars.length <= DRAFT_PREVIEW_MAX
    ? text
    : chars.slice(0, DRAFT_PREVIEW_MAX).join('');
}
