import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsISO8601,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { decryptMessageContent } from '../../common/utils/message-crypto.util';

/**
 * P3d B23 (messages-telegram, G's server order 2026-12-05): polls and quizzes. A poll is an ordinary text message
 * (its content is a readable fallback, so app 1.3.1 shows "📊 question / 1. option ...") with an optional `poll`
 * field. The question, options, quiz answer and explanation wait encrypted in message_polls.payload (the messages
 * envelope). One vote row per user per poll (unique key; several choices are a bitmask in that row).
 */
export const POLL_OPTIONS_MIN = 2;
export const POLL_OPTIONS_MAX = 10;
export const POLL_QUESTION_MAX = 300;
export const POLL_OPTION_MAX = 100;
export const POLL_EXPLANATION_MAX = 200;
export const POLL_CLOSE_MIN_MS = 30 * 1000;
export const POLL_CLOSE_MAX_MS = 366 * 24 * 3600 * 1000;

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

export class PollQuizInputDto {
  @ApiProperty({ description: 'The right answer (0-based option index).' })
  @IsInt()
  @Min(0)
  @Max(POLL_OPTIONS_MAX - 1)
  correct_option!: number;

  @ApiPropertyOptional({
    description:
      'Shown once the user has answered (or the quiz is closed), at most 200 characters.',
  })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(POLL_EXPLANATION_MAX)
  explanation?: string;
}

export class CreatePollDto {
  @ApiProperty({ maxLength: POLL_QUESTION_MAX })
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(POLL_QUESTION_MAX)
  question!: string;

  @ApiProperty({
    type: [String],
    description: '2 to 10 different options, each 1-100 characters.',
  })
  @Transform(({ value }: { value: unknown }) =>
    Array.isArray(value)
      ? (value as unknown[]).map((v) => (typeof v === 'string' ? v.trim() : v))
      : value,
  )
  @IsArray()
  @ArrayMinSize(POLL_OPTIONS_MIN)
  @ArrayMaxSize(POLL_OPTIONS_MAX)
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  @MaxLength(POLL_OPTION_MAX, { each: true })
  options!: string[];

  @ApiPropertyOptional({
    description:
      'Default true: only counts are shown. false: members who can see the results also see who chose what.',
  })
  @IsOptional()
  @IsBoolean()
  is_anonymous?: boolean;

  @ApiPropertyOptional({
    description: 'Several answers per user (not for a quiz).',
  })
  @IsOptional()
  @IsBoolean()
  allows_multiple?: boolean;

  @ApiPropertyOptional({
    type: PollQuizInputDto,
    description:
      'Makes it a quiz: one right answer, a vote cannot be taken back.',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => PollQuizInputDto)
  quiz?: PollQuizInputDto;

  @ApiPropertyOptional({
    description:
      'Closes by itself at this time (ISO 8601 with a zone; 30 s to 1 year ahead).',
  })
  @IsOptional()
  @IsISO8601({ strict: true, strictSeparator: true })
  @Matches(/(Z|[+-]\d{2}:\d{2})$/, {
    message: 'closes_at needs a time zone (Z or +07:00)',
  })
  closes_at?: string;

  @ApiPropertyOptional({ description: 'Post it into this group topic.' })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  topic_hash?: string;

  @ApiPropertyOptional({ description: 'P3c: post it silently.' })
  @IsOptional()
  @IsBoolean()
  silent?: boolean;
}

export class PollVoteDto {
  @ApiProperty({
    type: [Number],
    description:
      'The chosen option indexes (exactly one unless the poll allows several).',
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(POLL_OPTIONS_MAX)
  @IsInt({ each: true })
  @Min(0, { each: true })
  @Max(POLL_OPTIONS_MAX - 1, { each: true })
  options!: number[];
}

/** What waits encrypted in message_polls.payload. */
export type PollSpec = {
  question: string;
  options: string[];
  correct_option?: number;
  explanation?: string;
};

export type PollRow = {
  id: number;
  message_id: number;
  payload: string;
  payload_key: string | null;
  option_count: number;
  is_anonymous: boolean;
  allows_multiple: boolean;
  is_quiz: boolean;
  closes_at: Date | null;
  closed_at: Date | null;
  created_at?: Date;
  _count?: { votes: number };
};

export function openPollSpec(
  row: Pick<PollRow, 'payload' | 'payload_key'>,
): PollSpec | null {
  try {
    const text = decryptMessageContent({
      message_conent: row.payload,
      message_key: row.payload_key,
    });
    return text ? (JSON.parse(text) as PollSpec) : null;
  } catch {
    return null;
  }
}

export const pollIsClosed = (
  p: Pick<PollRow, 'closed_at' | 'closes_at'>,
  now = new Date(),
) => !!p.closed_at || (!!p.closes_at && p.closes_at.getTime() <= now.getTime());

export const maskOf = (options: number[]) =>
  options.reduce((m, i) => m | (1 << i), 0);
export const optionsOf = (mask: number, count: number) =>
  Array.from({ length: count }, (_, i) => i).filter((i) => mask & (1 << i));

/** The readable text old apps show for a poll (also what search finds). */
export function pollFallback(spec: PollSpec, quiz: boolean): string {
  return [
    `${quiz ? '❓' : '📊'} ${spec.question}`,
    '',
    ...spec.options.map((o, i) => `${i + 1}. ${o}`),
  ].join('\n');
}

export class PollOptionDto {
  @ApiProperty() text!: string;
  @ApiPropertyOptional({
    type: Number,
    nullable: true,
    description: 'Votes for it; null until the results are visible to you.',
  })
  voters!: number | null;
  @ApiPropertyOptional({
    type: [String],
    nullable: true,
    description:
      'Who chose it (only for a poll that is not anonymous, once results are visible).',
  })
  user_ids!: string[] | null;
}

/** A poll as one viewer may see it. */
export class PollDto {
  @ApiProperty() question!: string;
  @ApiProperty({ type: [PollOptionDto] }) options!: PollOptionDto[];
  @ApiProperty() is_anonymous!: boolean;
  @ApiProperty() allows_multiple!: boolean;
  @ApiProperty() is_quiz!: boolean;
  @ApiProperty() is_closed!: boolean;
  @ApiPropertyOptional({ type: Date, nullable: true }) closes_at!: Date | null;
  @ApiPropertyOptional({ type: Date, nullable: true }) closed_at!: Date | null;
  @ApiProperty({ description: 'How many members voted (everyone sees this).' })
  total_voters!: number;
  @ApiProperty({
    description:
      'Counts are visible to you: you voted, you made it, or it is closed.',
  })
  results_visible!: boolean;
  @ApiPropertyOptional({
    type: [Number],
    nullable: true,
    description:
      'Your choice; null when you have not voted (or this view is not for you).',
  })
  my_options!: number[] | null;
  @ApiPropertyOptional({
    type: Number,
    nullable: true,
    description:
      'Quiz only: the right answer, only after you answered, for its maker, or once closed.',
  })
  correct_option!: number | null;
  @ApiPropertyOptional({ type: String, nullable: true })
  explanation!: string | null;
}

export type PollViewer = {
  /** null: a view for no one in particular (broadcasts): nothing hidden is shown */
  userId: string | null;
  /** the poll message's sender */
  creatorId: string;
  myMask: number | null;
  /** per option counts and (not anonymous) voters, when known */
  counts?: number[] | null;
  userIds?: string[][] | null;
  total?: number;
  now?: Date;
};

/** The poll as this viewer may see it: counts after voting/closing; quiz answers hidden until answered (PM). */
export function pollView(row: PollRow, v: PollViewer): PollDto | null {
  const spec = openPollSpec(row);
  if (!spec) return null;
  const closed = pollIsClosed(row, v.now);
  const voted = v.myMask != null;
  const mine = v.userId != null && v.userId === v.creatorId;
  const visible = v.userId != null && (voted || mine || closed);
  const reveal = row.is_quiz && visible;
  return {
    question: spec.question,
    options: spec.options.map((text, i) => ({
      text,
      voters: visible && v.counts ? (v.counts[i] ?? 0) : null,
      user_ids:
        visible && !row.is_anonymous && v.userIds ? (v.userIds[i] ?? []) : null,
    })),
    is_anonymous: row.is_anonymous,
    allows_multiple: row.allows_multiple,
    is_quiz: row.is_quiz,
    is_closed: closed,
    closes_at: row.closes_at,
    closed_at: row.closed_at,
    total_voters: v.total ?? row._count?.votes ?? 0,
    results_visible: visible && !!v.counts,
    my_options: voted ? optionsOf(v.myMask!, row.option_count) : null,
    correct_option: reveal ? (spec.correct_option ?? null) : null,
    explanation: reveal ? (spec.explanation ?? null) : null,
  };
}
