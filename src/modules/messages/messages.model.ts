import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  MinLength,
  Min,
  ValidateNested,
  IsISO8601,
} from 'class-validator';
import type {
  message_attachments,
  message_deliveries,
  message_mentions,
  message_reactions,
  message_reads,
  messages,
} from '../../../generated/prisma/client';
import { attachment_type, message_type } from '../../../generated/prisma/enums';
import { decryptMessageContent } from '../../common/utils/message-crypto.util';
import {
  StickerDto,
  type StickerRow,
  stickerView,
} from '../stickers/sticker-view';

export const MEDIA_SIZE_MAX = 25 * 1024 * 1024;
export const MEDIA_PX_MAX = 20_000;
export const MEDIA_DURATION_MS_MAX = 6 * 60 * 60 * 1000;
/** base64 of 1-64 bytes: at most 88 chars, and an 88-char value must end in "==" (65 and 66 bytes are 88 too). */
export const WAVEFORM_B64_RE =
  /^(?=.{4,88}$)(?!.{86}(?!==)..$)(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

import type { LinkPreview } from './link-preview.fetcher';
import { PollDto, PollRow, pollView } from './polls.model';
import { attachmentFileName } from './media-kinds';

/** P3e B20: a link preview, as the server read it (plain text; never from a client). */
export class LinkPreviewDto implements LinkPreview {
  @ApiProperty() url!: string;
  @ApiProperty() site_name!: string;
  @ApiPropertyOptional({ type: String, nullable: true }) title!: string | null;
  @ApiPropertyOptional({ type: String, nullable: true })
  description!: string | null;
}

export function openLinkPreview(
  row: { payload: string; payload_key: string | null } | null | undefined,
): LinkPreview | null {
  if (!row) return null;
  try {
    const text = decryptMessageContent({
      message_conent: row.payload,
      message_key: row.payload_key,
    });
    return text ? (JSON.parse(text) as LinkPreview) : null;
  } catch {
    return null;
  }
}

/** P3b B2: the longest quote (UTF-16 code units). */
export const QUOTE_MAX_LENGTH = 1024;

const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;

/**
 * P3b B2: the quote range if it lies inside this text and cuts no surrogate pair in half; otherwise null. Used on
 * send (refuse) and on read (a later edit or delete of the replied message just drops the quote).
 */
export function quoteIn(
  text: string | null | undefined,
  offset: number | null | undefined,
  length: number | null | undefined,
): { offset: number; length: number } | null {
  if (typeof text !== 'string' || offset == null || length == null) return null;
  if (!Number.isInteger(offset) || !Number.isInteger(length)) return null;
  if (offset < 0 || length < 1 || length > QUOTE_MAX_LENGTH) return null;
  const end = offset + length;
  if (end > text.length) return null;
  if (
    isLow(text.charCodeAt(offset)) ||
    (end < text.length && isLow(text.charCodeAt(end)))
  )
    return null;
  return { offset, length };
}

export class AttachmentInputDto {
  @ApiProperty({
    description:
      'The `file_url` returned by POST v1/attachments/upload, by the same user, within 24 h, used once.',
    maxLength: 255,
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  file_url!: string;

  @ApiPropertyOptional({
    enum: attachment_type,
    description:
      'Ignored: the server takes the type from its own upload record (the signed file_url).',
  })
  @IsOptional()
  @IsEnum(attachment_type)
  file_type?: attachment_type;

  // P2 media metadata: display hints from the client (the server keeps the type from the upload proof)
  @ApiPropertyOptional({
    description: 'A voice note (kept only when the upload is audio).',
  })
  @IsOptional()
  @IsBoolean()
  is_voice?: boolean;

  @ApiPropertyOptional({ description: 'File size in bytes (1-25 MB).' })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MEDIA_SIZE_MAX)
  size?: number;

  @ApiPropertyOptional({ description: 'Image/video width in pixels.' })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MEDIA_PX_MAX)
  width?: number;

  @ApiPropertyOptional({ description: 'Image/video height in pixels.' })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MEDIA_PX_MAX)
  height?: number;

  @ApiPropertyOptional({ description: 'Audio/video length in ms (max 6 h).' })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MEDIA_DURATION_MS_MAX)
  duration_ms?: number;

  @ApiPropertyOptional({
    description:
      'Voice waveform, base64 of at most 64 bytes (one byte per bar).',
  })
  @IsOptional()
  @IsString()
  @Matches(WAVEFORM_B64_RE)
  waveform?: string;

  @ApiPropertyOptional({
    description:
      "The file's name as the user picked it (shown to members). Folders, control and bidi characters are removed and the real extension is kept.",
    maxLength: 1024,
  })
  @IsOptional()
  @IsString()
  @MaxLength(1024)
  file_name?: string;
}

/** The media fields an attachment row carries (P2). */
export type AttachmentMeta = {
  is_voice: boolean;
  size: number | null;
  width: number | null;
  height: number | null;
  duration_ms: number | null;
  waveform: Uint8Array | null;
  thumb_url: string | null;
  file_name: string | null;
};

export class MessageAttachmentDto implements Pick<
  message_attachments,
  'id' | 'file_url' | 'file_type'
> {
  @ApiProperty({ description: 'The internal id of the attachment.' })
  id: number;

  @ApiProperty({ description: 'URL of the file.' })
  file_url: string;

  @ApiProperty({ description: 'The kind of file.' })
  file_type: string;

  @ApiProperty({ description: 'P2: a voice note (audio only).' })
  is_voice: boolean;

  @ApiPropertyOptional({ type: Number, nullable: true })
  size: number | null;

  @ApiPropertyOptional({ type: Number, nullable: true })
  width: number | null;

  @ApiPropertyOptional({ type: Number, nullable: true })
  height: number | null;

  @ApiPropertyOptional({ type: Number, nullable: true })
  duration_ms: number | null;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description: 'Voice waveform as base64 (at most 64 bytes).',
  })
  waveform: string | null;

  @ApiPropertyOptional({ type: String, nullable: true })
  thumb_url: string | null;

  @ApiProperty({
    description:
      "The name to show: the sender's cleaned file name, else the last part of the stored path.",
  })
  file_name: string;

  constructor(
    attachment: Pick<message_attachments, 'id' | 'file_url' | 'file_type'> &
      Partial<AttachmentMeta>,
    baseUrl: string,
  ) {
    this.id = attachment.id;
    this.file_url = baseUrl + attachment.file_url;
    this.file_type = attachment.file_type;
    this.is_voice = attachment.is_voice ?? false;
    this.size = attachment.size ?? null;
    this.width = attachment.width ?? null;
    this.height = attachment.height ?? null;
    this.duration_ms = attachment.duration_ms ?? null;
    this.waveform = attachment.waveform
      ? Buffer.from(attachment.waveform).toString('base64')
      : null;
    this.thumb_url = attachment.thumb_url
      ? baseUrl + attachment.thumb_url
      : null;
    this.file_name = attachmentFileName(
      attachment.file_url,
      attachment.file_name,
    );
  }
}

export class MessageReactionDto implements Pick<
  message_reactions,
  'user_id' | 'reaction' | 'created_at'
> {
  @ApiProperty({
    description: "The reacting user's unique identifier in the calling system.",
  })
  user_id: string;

  @ApiProperty({ description: 'The emoji/reaction.' })
  reaction: string;

  @ApiProperty({ description: 'When this reaction was set (or last changed).' })
  created_at: Date;

  constructor(
    reaction: Pick<message_reactions, 'user_id' | 'reaction' | 'created_at'>,
  ) {
    this.user_id = reaction.user_id;
    this.reaction = reaction.reaction;
    this.created_at = reaction.created_at;
  }
}

export class MessageReadDto implements Pick<
  message_reads,
  'user_id' | 'read_at'
> {
  @ApiProperty({
    description: "The reading user's unique identifier in the calling system.",
  })
  user_id: string;

  @ApiProperty({ description: 'When they read this message.' })
  read_at: Date;

  constructor(read: Pick<message_reads, 'user_id' | 'read_at'>) {
    this.user_id = read.user_id;
    this.read_at = read.read_at;
  }
}

export class MessageDeliveryDto implements Pick<
  message_deliveries,
  'user_id' | 'delivered_at'
> {
  @ApiProperty({
    description: "The recipient's unique identifier in the calling system.",
  })
  user_id: string;

  @ApiProperty({ description: 'When this message was delivered to them.' })
  delivered_at: Date;

  constructor(delivery: Pick<message_deliveries, 'user_id' | 'delivered_at'>) {
    this.user_id = delivery.user_id;
    this.delivered_at = delivery.delivered_at;
  }
}

/** Pb1: one mention in the message text (UTF-16 range of the typed "@Name"); checked by the server. */
export class MentionInputDto {
  @ApiProperty({
    description:
      "The mentioned member's user id (a member of this group, not you).",
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  user_id!: string;

  @ApiProperty({
    description: 'Where the "@Name" starts in the text, in UTF-16 code units.',
  })
  @IsInt()
  @Min(0)
  @Max(5000)
  offset!: number;

  @ApiProperty({
    description: 'How long the "@Name" is, in UTF-16 code units (2 to 256).',
  })
  @IsInt()
  @Min(2)
  @Max(256)
  length!: number;
}

/** P3b B2: quote a part of the replied message's text (UTF-16 code units, like mentions). */
export class QuoteInputDto {
  @ApiProperty({
    description:
      "Where the quote starts in the replied message's text (UTF-16 code units).",
  })
  @IsInt()
  @Min(0)
  @Max(5000)
  offset!: number;

  @ApiProperty({
    description: 'How long the quote is, in UTF-16 code units (1 to 1024).',
  })
  @IsInt()
  @Min(1)
  @Max(QUOTE_MAX_LENGTH)
  length!: number;
}

export class SendMessageDto {
  @ApiPropertyOptional({
    description: 'The message content. Can be empty if there are attachments.',
    maxLength: 5000,
  })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(5000)
  content?: string;

  @ApiPropertyOptional({
    enum: message_type,
    description: 'Defaults to "text".',
  })
  @IsOptional()
  @IsEnum(message_type)
  type?: message_type;

  @ApiPropertyOptional({
    description: 'The hash of the message being replied to, if any.',
  })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  replied_message_hash?: string;

  @ApiPropertyOptional({
    description:
      'Post into this group topic (its hash). Omit for General (no topic).',
  })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  topic_hash?: string;

  @ApiPropertyOptional({
    description:
      'Media attachments for this message (already uploaded elsewhere; this just records the URLs).',
    type: [AttachmentInputDto],
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => AttachmentInputDto)
  attachments?: AttachmentInputDto[];

  @ApiPropertyOptional({
    description:
      'Pb1: group members this message mentions, as ranges of its text (at most 20). Group chats only.',
    type: [MentionInputDto],
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => MentionInputDto)
  mentions?: MentionInputDto[];

  @ApiPropertyOptional({
    description:
      "P3b: quote part of the replied message's text (needs replied_message_hash; the range must lie inside that text).",
    type: QuoteInputDto,
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => QuoteInputDto)
  quote?: QuoteInputDto;

  @ApiPropertyOptional({
    description:
      'P3c: true sends it silently: members get it without a sound and no mobile push (also for mentions).',
  })
  @IsOptional()
  @IsBoolean()
  silent?: boolean;

  @ApiPropertyOptional({
    description:
      'P3e: false sends it without a link preview. Absent: the server previews the first link (when enabled).',
  })
  @IsOptional()
  @IsBoolean()
  link_preview?: boolean;
}

/** P3c B21: the latest a message can be scheduled (Telegram: one year). */
export const SCHEDULE_MAX_AHEAD_MS = 366 * 24 * 3600 * 1000;
/** P3c B21: the earliest (closer than this, send it now). */
export const SCHEDULE_MIN_AHEAD_MS = 10 * 1000;
/** P3c B21: queued messages one user may have in one conversation (Telegram: 100). */
export const SCHEDULED_PER_CONVERSATION_MAX = 100;

export class ScheduleMessageDto extends SendMessageDto {
  @ApiProperty({
    description:
      'P3c: when to send it (ISO 8601 with a zone, e.g. 2026-12-24T08:00:00+07:00): at least 10 s and at most a year ahead.',
  })
  @IsISO8601({ strict: true, strictSeparator: true })
  @Matches(/(Z|[+-]\d{2}:\d{2})$/, {
    message: 'send_at needs a time zone (Z or +07:00)',
  })
  send_at!: string;
}

/** P3c: a message waiting to be sent, as its sender sees it (no one else can). */
export class ScheduledMessageDto {
  @ApiProperty() hash!: string;
  @ApiProperty() conversation_hash!: string;
  @ApiProperty() send_at!: Date;
  @ApiProperty({
    description:
      'pending (waits), sending (the timer has it), failed (could not be sent: see error_code; delete it or send again)',
  })
  status!: string;
  @ApiPropertyOptional({ type: String, nullable: true })
  error_code!: string | null;
  @ApiProperty() is_silent!: boolean;
  @ApiProperty({ enum: message_type }) type!: message_type;
  @ApiPropertyOptional({ type: String, nullable: true })
  content!: string | null;
  @ApiPropertyOptional({ type: String, nullable: true })
  replied_message_hash!: string | null;
  @ApiPropertyOptional({ type: String, nullable: true })
  topic_hash!: string | null;
  @ApiPropertyOptional({ type: QuoteInputDto, nullable: true })
  quote!: { offset: number; length: number } | null;
  @ApiProperty({ type: [MentionInputDto] })
  mentions!: MentionInputDto[];
  @ApiProperty({ type: [MessageAttachmentDto] })
  attachments!: MessageAttachmentDto[];
  @ApiProperty() created_at!: Date;
}

export class ScheduledMessageListDto {
  @ApiProperty({ type: [ScheduledMessageDto] })
  data!: ScheduledMessageDto[];
}

export class ReactToMessageDto {
  @ApiProperty({
    description:
      'The emoji/reaction to apply. Replaces any existing reaction from you on this message.',
    maxLength: 32,
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(32)
  reaction!: string;

  @ApiPropertyOptional({
    description:
      'P3a: true adds this emoji next to your other reactions (at most REACTIONS_PER_USER_MAX, the same emoji twice is a no-op). Absent or false: replaces all your reactions on this message (the app 1.3.1 behaviour).',
  })
  @IsOptional()
  @IsBoolean()
  add?: boolean;
}

/** P3a B9: DELETE .../reactions?reaction=<emoji> removes that one; without it, all of yours (as before). */
export class RemoveReactionQueryDto {
  @ApiPropertyOptional({
    description: 'Remove only this emoji. Absent: all your reactions.',
    maxLength: 32,
  })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(32)
  reaction?: string;
}

/** P3a B7: DELETE .../:message_hash?for=me hides the message for you only; absent or everyone: unsend (as before). */
export class DeleteMessageQueryDto {
  @ApiPropertyOptional({
    description:
      'me = delete for me (any message you can see; others still see it). everyone or absent = unsend your own message.',
    enum: ['me', 'everyone'],
  })
  @IsOptional()
  @IsIn(['me', 'everyone'])
  for?: 'me' | 'everyone';
}

export class EditMessageDto {
  @ApiProperty({ description: 'The new message content.', maxLength: 5000 })
  @IsString()
  @IsNotEmpty()
  @MaxLength(5000)
  content!: string;

  @ApiPropertyOptional({
    type: [MentionInputDto],
    description:
      'Pb1: the mentions of the new text. Omitted: the stored ones that still point at an "@" are kept.',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => MentionInputDto)
  mentions?: MentionInputDto[];

  @ApiPropertyOptional({
    description:
      'P3e: false = no link preview (any stored one is removed), true = preview the first link. Omitted: as the message was (a sender who turned the preview off keeps it off).',
  })
  @IsOptional()
  @IsBoolean()
  link_preview?: boolean;
}

export class ForwardMessageDto {
  @ApiProperty({
    description: 'Hash of the conversation to forward this message into.',
  })
  @IsString()
  @IsNotEmpty()
  target_conversation_hash!: string;

  @ApiPropertyOptional({
    description:
      'P3b: true sends it as your own message, without "forwarded from" (Telegram\'s hide sender name). Absent or false: as before.',
  })
  @IsOptional()
  @IsBoolean()
  hide_sender?: boolean;
}

export class ListMessagesQueryDto {
  @ApiPropertyOptional({
    description:
      'Return messages older than this message id (cursor-based pagination).',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  cursor?: number;

  @ApiPropertyOptional({
    description: 'Max number of messages to return.',
    default: 30,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @ApiPropertyOptional({
    description:
      'Only this group topic (its hash), or "general" for messages outside any topic. Omit for all messages.',
  })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  topic_hash?: string;
}

export class SearchMessagesQueryDto {
  @ApiProperty({
    description:
      'Text to search for in message content (2-100 characters after trimming).',
    minLength: 2,
    maxLength: 100,
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MinLength(2)
  @MaxLength(100)
  q!: string;

  @ApiPropertyOptional({
    description:
      'Return messages older than this message id (cursor-based pagination).',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  cursor?: number;

  @ApiPropertyOptional({
    description:
      'Max number of messages to return (1-50). One call scans at most 2000 messages; a page can hold fewer than `limit` with a non-null next_cursor, so keep paging until next_cursor is null.',
    default: 20,
    maximum: 50,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit?: number;

  @ApiPropertyOptional({
    enum: ['media', 'files', 'voice', 'audio', 'links'],
    description:
      'P3i: only messages of this kind (the shared-media tabs): media = photos and videos, files = documents, voice = voice notes, audio = other audio (these match the caption or the file name), links = messages with an http(s) link.',
  })
  @IsOptional()
  @IsIn(['media', 'files', 'voice', 'audio', 'links'])
  type?: MediaKind;
}

type RepliedMessageInput = Pick<
  messages,
  | 'id'
  | 'hash'
  | 'sender_id'
  | 'type'
  | 'message_conent'
  | 'message_key'
  | 'created_at'
>;

export class RepliedMessageDto implements Pick<
  messages,
  'id' | 'hash' | 'sender_id' | 'type' | 'created_at'
> {
  @ApiProperty({ description: 'The internal id of the message.' })
  id: number;

  @ApiPropertyOptional({
    description: 'The public hash of the message.',
    type: String,
    nullable: true,
  })
  hash: string | null;

  @ApiProperty({
    description: "The sender's unique identifier in the calling system.",
  })
  sender_id: string;

  @ApiProperty({ enum: message_type, nullable: true })
  type: message_type | null;

  @ApiPropertyOptional({
    description: 'The message content.',
    type: String,
    nullable: true,
  })
  content: string | null;

  @ApiProperty({ description: 'When the message was sent.' })
  created_at: Date;

  constructor(message: RepliedMessageInput) {
    this.id = message.id;
    this.hash = message.hash;
    this.sender_id = message.sender_id;
    this.type = message.type;
    this.content = decryptMessageContent(message);
    this.created_at = message.created_at;
  }
}

type MessageInput = Pick<
  messages,
  | 'id'
  | 'hash'
  | 'conversation_id'
  | 'sender_id'
  | 'type'
  | 'message_conent'
  | 'message_key'
  | 'replied_message_id'
  | 'edited_at'
  | 'deleted_at'
  | 'is_pinned'
  | 'pinned_at'
  | 'pinned_by'
  | 'original_sender_id'
  | 'topic_id'
  | 'created_at'
> &
  Partial<
    Pick<
      messages,
      | 'quote_offset'
      | 'quote_length'
      | 'is_silent'
      | 'contact_user_id'
      | 'expires_at'
      | 'erased_at'
    >
  > & {
    /** P3d */
    poll?: PollRow | null;
    /** P3e */
    link_preview?: { payload: string; payload_key: string | null } | null;
    /** T3 */
    sticker?: StickerRow | null;
    replied_message?: RepliedMessageInput | null;
    attachments?: Pick<message_attachments, 'id' | 'file_url' | 'file_type'>[];
    reactions?: Pick<
      message_reactions,
      'user_id' | 'reaction' | 'created_at'
    >[];
    reads?: Pick<message_reads, 'user_id' | 'read_at'>[];
    deliveries?: Pick<message_deliveries, 'user_id' | 'delivered_at'>[];
    mentions?: Pick<
      message_mentions,
      'mentioned_user_id' | 'text_offset' | 'text_length'
    >[];
  };

export class MessageMentionDto {
  @ApiProperty({ description: 'The mentioned user.' })
  user_id: string;

  @ApiProperty({
    description: 'Start of the "@Name" in content (UTF-16 code units).',
  })
  offset: number;

  @ApiProperty({ description: 'Length of the "@Name" (UTF-16 code units).' })
  length: number;

  constructor(
    m: Pick<
      message_mentions,
      'mentioned_user_id' | 'text_offset' | 'text_length'
    >,
  ) {
    this.user_id = m.mentioned_user_id;
    this.offset = m.text_offset;
    this.length = m.text_length;
  }
}

/** P3j B25: the shared contact's chat id (the OMS officer id); never a name, phone or id number. */
export class ContactRefDto {
  @ApiProperty() user_id!: string;
}

/** P3j B25: the trusted client (OMS api) shares an officer contact into a conversation for one of its users. */
export class ServerSendContactDto {
  @ApiProperty({
    description: 'The sending user (a member of the conversation).',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  sender_id!: string;

  @ApiProperty({
    description:
      "The shared officer's chat id; OMS checked that the sender may see this officer.",
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  contact_user_id!: string;
}

export class MessageResponseDto implements Pick<
  messages,
  | 'id'
  | 'hash'
  | 'conversation_id'
  | 'sender_id'
  | 'type'
  | 'replied_message_id'
  | 'edited_at'
  | 'deleted_at'
  | 'is_pinned'
  | 'pinned_at'
  | 'pinned_by'
  | 'original_sender_id'
  | 'created_at'
> {
  @ApiProperty({ description: 'The internal id of the message.' })
  id: number;

  @ApiPropertyOptional({
    description: 'The public hash of the message.',
    type: String,
    nullable: true,
  })
  hash: string | null;

  @ApiProperty({
    description: 'The internal id of the conversation the message belongs to.',
  })
  conversation_id: number;

  @ApiProperty({
    description: "The sender's unique identifier in the calling system.",
  })
  sender_id: string;

  @ApiProperty({ enum: message_type, nullable: true })
  type: message_type | null;

  @ApiPropertyOptional({
    description: 'The message content.',
    type: String,
    nullable: true,
  })
  content: string | null;

  @ApiPropertyOptional({
    description: 'The id of the message being replied to.',
    type: Number,
    nullable: true,
  })
  replied_message_id: number | null;

  @ApiPropertyOptional({
    description: 'The message being replied to, if any.',
    type: RepliedMessageDto,
    nullable: true,
  })
  replied_message: RepliedMessageDto | null;

  @ApiPropertyOptional({
    description: 'When this message was last edited, if ever.',
    type: Date,
    nullable: true,
  })
  edited_at: Date | null;

  @ApiPropertyOptional({
    description:
      'When this message was deleted (unsent), if ever. `content` and `attachments` are cleared once set — render a placeholder instead.',
    type: Date,
    nullable: true,
  })
  deleted_at: Date | null;

  @ApiProperty({ type: [MessageAttachmentDto] })
  attachments: MessageAttachmentDto[];

  @ApiProperty({ type: [MessageReactionDto] })
  reactions: MessageReactionDto[];

  @ApiProperty({
    description: 'Who has read this message ("seen by").',
    type: [MessageReadDto],
  })
  reads: MessageReadDto[];

  @ApiProperty({
    description:
      "Who this message has been delivered to (reached their device, whether or not they've read it yet).",
    type: [MessageDeliveryDto],
  })
  deliveries: MessageDeliveryDto[];

  @ApiProperty({
    description:
      'Pb1: who this message mentions (ranges of content). Empty for a deleted message.',
    type: [MessageMentionDto],
  })
  mentions: MessageMentionDto[];

  @ApiPropertyOptional({
    description:
      'P3b: the part of replied_message.content this reply quotes; null when none, or when that text no longer holds the range (edited or deleted).',
    type: QuoteInputDto,
    nullable: true,
  })
  quote: { offset: number; length: number } | null;

  @ApiProperty({
    description:
      'P3c: sent silently (show it without a sound; no push was sent).',
  })
  is_silent: boolean;

  @ApiPropertyOptional({
    type: PollDto,
    nullable: true,
    description:
      'P3d: a poll or quiz (content is its readable fallback). Counts, your vote and quiz answers come from GET .../poll and the list.',
  })
  poll: PollDto | null;

  @ApiPropertyOptional({
    type: LinkPreviewDto,
    nullable: true,
    description:
      'P3e: the server-fetched preview of the first link (plain text). It may arrive later as message:link_preview.',
  })
  link_preview: LinkPreviewDto | null;

  @ApiProperty({
    type: ContactRefDto,
    nullable: true,
    description:
      'P3j B25: a shared officer contact (only its chat id). The card (name, position, unit, photo) comes from OMS GET v2/admin/chat/contact-card/:officerId for each viewer; "unavailable" when OMS answers 404.',
  })
  contact: ContactRefDto | null;

  @ApiProperty({
    type: StickerDto,
    nullable: true,
    description:
      'T3: a sticker message (its content is the sticker emoji, the fallback for older apps). url null = taken down: show the emoji.',
  })
  sticker: StickerDto | null;

  @ApiProperty({
    description:
      'Whether this message is pinned in its conversation. Distinct from pinning a *conversation* to the top of the inbox.',
  })
  is_pinned: boolean;

  @ApiPropertyOptional({
    description: 'When this message was pinned, if it is.',
    type: Date,
    nullable: true,
  })
  pinned_at: Date | null;

  @ApiPropertyOptional({
    description: "Who pinned this message, if it's pinned.",
    type: String,
    nullable: true,
  })
  pinned_by: string | null;

  @ApiProperty({
    description: 'Whether this message was forwarded from another message.',
  })
  is_forwarded: boolean;

  @ApiPropertyOptional({
    description: 'The sender of the original message this was forwarded from.',
    type: String,
    nullable: true,
  })
  original_sender_id: string | null;

  @ApiPropertyOptional({
    description:
      'The group topic this message is in (a topic `id`); null = General (no topic).',
    type: Number,
    nullable: true,
  })
  topic_id: number | null;

  @ApiProperty({ description: 'When this message was sent.' })
  created_at: Date;

  @ApiPropertyOptional({
    description:
      'T4: when this message disappears (the chat had a timer when it was sent); null = never. Hide it at that time; the server erases it soon after and sends message:expired.',
    type: Date,
    nullable: true,
  })
  expires_at: Date | null;

  constructor(message: MessageInput, baseUrl: string) {
    this.id = message.id;
    this.hash = message.hash;
    this.conversation_id = message.conversation_id;
    this.sender_id = message.sender_id;
    this.type = message.type;
    this.content = decryptMessageContent(message);
    this.replied_message_id = message.replied_message_id;
    this.replied_message = message.replied_message
      ? new RepliedMessageDto(message.replied_message)
      : null;
    this.is_silent = message.is_silent === true;
    this.link_preview = message.deleted_at
      ? null
      : openLinkPreview(message.link_preview);
    this.contact =
      message.contact_user_id && !message.deleted_at
        ? { user_id: message.contact_user_id }
        : null;
    this.sticker = message.deleted_at
      ? null
      : stickerView(message.sticker, baseUrl);
    this.poll =
      message.poll && !message.deleted_at
        ? pollView(message.poll, {
            userId: null,
            creatorId: message.sender_id,
            myMask: null,
          })
        : null;
    this.quote = quoteIn(
      this.replied_message?.content,
      message.quote_offset,
      message.quote_length,
    );
    this.edited_at = message.edited_at;
    this.deleted_at = message.deleted_at;
    // T4: an expired message keeps its attachment rows as metadata only; nothing of them is shown
    this.attachments = message.erased_at
      ? []
      : (message.attachments ?? []).map(
          (attachment) => new MessageAttachmentDto(attachment, baseUrl),
        );
    this.reactions = (message.reactions ?? []).map(
      (reaction) => new MessageReactionDto(reaction),
    );
    this.reads = (message.reads ?? []).map((read) => new MessageReadDto(read));
    this.deliveries = (message.deliveries ?? []).map(
      (delivery) => new MessageDeliveryDto(delivery),
    );
    this.mentions = message.deleted_at
      ? []
      : [...(message.mentions ?? [])]
          .sort((a, b) => a.text_offset - b.text_offset)
          .map((m) => new MessageMentionDto(m));
    this.is_pinned = message.is_pinned;
    this.pinned_at = message.pinned_at;
    this.pinned_by = message.pinned_by;
    this.is_forwarded = !!message.original_sender_id;
    this.original_sender_id = message.original_sender_id;
    this.topic_id = message.topic_id;
    this.created_at = message.created_at;
    this.expires_at = message.expires_at ?? null;
  }
}

export class MarkReadResultDto {
  @ApiProperty({ description: 'The conversation that was marked read.' })
  conversation_hash: string;

  @ApiProperty({
    description: 'How many previously-unread messages were marked read.',
  })
  read_count: number;

  @ApiPropertyOptional({
    description:
      'The id of the last message that was marked read, if any were.',
    type: Number,
    nullable: true,
  })
  last_read_message_id: number | null;

  @ApiPropertyOptional({
    description:
      'The topic that was marked read ("general" for General); null = the whole conversation.',
    type: String,
    nullable: true,
  })
  topic_hash: string | null;

  constructor(result: {
    conversation_hash: string;
    read_count: number;
    last_read_message_id: number | null;
    topic_hash: string | null;
  }) {
    this.conversation_hash = result.conversation_hash;
    this.read_count = result.read_count;
    this.last_read_message_id = result.last_read_message_id;
    this.topic_hash = result.topic_hash;
  }
}

export class MessageListResponseDto {
  @ApiProperty({ type: [MessageResponseDto] })
  data: MessageResponseDto[];

  @ApiPropertyOptional({
    description:
      'Pass as `cursor` to fetch the next (older) page. Null when there are no more messages.',
    type: Number,
    nullable: true,
  })
  next_cursor: number | null;

  constructor(input: {
    data: MessageResponseDto[];
    next_cursor: number | null;
  }) {
    this.data = input.data;
    this.next_cursor = input.next_cursor;
  }
}

export class UnreadMentionDto {
  @ApiProperty({ description: 'The message that mentions you.' })
  message_hash: string | null;

  @ApiProperty({ description: 'Its internal id (oldest first).' })
  message_id: number;

  @ApiPropertyOptional({
    description: 'Its topic id; null = General.',
    type: Number,
    nullable: true,
  })
  topic_id: number | null;

  @ApiProperty({ description: 'When it was sent.' })
  created_at: Date;

  constructor(m: {
    hash: string | null;
    id: number;
    topic_id: number | null;
    created_at: Date;
  }) {
    this.message_hash = m.hash;
    this.message_id = m.id;
    this.topic_id = m.topic_id;
    this.created_at = m.created_at;
  }
}

export class UnreadMentionListDto {
  @ApiProperty({
    type: [UnreadMentionDto],
    description:
      'Pb1: your unread mentions here, oldest first (at most 100), for "next @".',
  })
  data: UnreadMentionDto[];

  @ApiProperty({
    description: 'How many unread mentions you have here in all.',
  })
  total: number;

  constructor(data: UnreadMentionDto[], total: number) {
    this.data = data;
    this.total = total;
  }
}

/** P3f C15: the shared-media tabs (voice = voice notes, audio = other audio files). */
export const MEDIA_KINDS = [
  'media',
  'files',
  'voice',
  'audio',
  'links',
] as const;
export type MediaKind = (typeof MEDIA_KINDS)[number];

export class MediaGalleryQueryDto {
  @ApiProperty({
    enum: MEDIA_KINDS,
    description:
      'media = photos and videos, files = documents, voice = voice notes, audio = other audio, links = messages with an http(s) link.',
  })
  @IsIn(MEDIA_KINDS)
  type!: MediaKind;

  @ApiPropertyOptional({
    description:
      'Return messages older than this message id (cursor-based pagination).',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  cursor?: number;

  @ApiPropertyOptional({
    description:
      'Max messages per page: 1-100 (default 30); links 1-50 (default 20). Links scan at most 2000 messages per call, so a links page can hold fewer than `limit` with a non-null next_cursor: keep paging until it is null.',
    default: 30,
    maximum: 100,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @ApiPropertyOptional({
    description:
      'Only this group topic (its hash), or "general" for messages outside any topic. Omit for all.',
  })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  topic_hash?: string;
}

export class MediaCountsQueryDto {
  @ApiPropertyOptional({
    description:
      'Only this group topic (its hash), or "general". Omit for all.',
  })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  topic_hash?: string;
}

/** P3f C15: attachments of each kind in the conversation (links are not counted). */
export class MediaCountsDto {
  @ApiProperty({ description: 'Photos and videos.' })
  media: number;

  @ApiProperty({ description: 'Documents.' })
  files: number;

  @ApiProperty({ description: 'Voice notes.' })
  voice: number;

  @ApiProperty({ description: 'Other audio files.' })
  audio: number;

  constructor(c: {
    media: number;
    files: number;
    voice: number;
    audio: number;
  }) {
    this.media = c.media;
    this.files = c.files;
    this.voice = c.voice;
    this.audio = c.audio;
  }
}
