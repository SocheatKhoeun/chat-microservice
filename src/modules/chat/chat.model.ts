import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDefined,
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  Min,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import {
  CALL_SIGNAL_MAX_BYTES,
  MaxJsonBytes,
} from '../../common/validators/max-json-bytes.validator';
import { call_type, message_type } from '../../../generated/prisma/enums';
import { AttachmentInputDto, QuoteInputDto } from '../messages/messages.model';

export class JoinConversationDto {
  @IsString()
  @IsNotEmpty()
  conversation_hash!: string;
}

export class MarkReadDto {
  @IsString()
  @IsNotEmpty()
  conversation_hash!: string;

  // Only this topic (its hash) or "general"; omit for the whole conversation
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  topic_hash?: string;
}

export class TypingDto {
  @IsString()
  @IsNotEmpty()
  conversation_hash!: string;
}

export class WsSendMessageDto {
  @IsString()
  @IsNotEmpty()
  conversation_hash!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(5000)
  body!: string;

  @IsOptional()
  @IsEnum(message_type)
  type?: message_type;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  replied_message_hash?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => AttachmentInputDto)
  attachments?: AttachmentInputDto[];

  // Group topic hash; omit for General
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  topic_hash?: string;

  // P3b: quote part of the replied message (needs replied_message_hash)
  @IsOptional()
  @ValidateNested()
  @Type(() => QuoteInputDto)
  quote?: QuoteInputDto;

  // P3c: send silently (no sound, no push)
  @IsOptional()
  @IsBoolean()
  silent?: boolean;

  // P3e: false = no link preview
  @IsOptional()
  @IsBoolean()
  link_preview?: boolean;
}

export class CallInviteDto {
  @IsString()
  @IsNotEmpty()
  conversation_hash!: string;

  @IsEnum(call_type)
  type!: call_type;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(16)
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  participant_user_ids?: string[];
}

export class CallActionDto {
  @IsString()
  @IsNotEmpty()
  call_hash!: string;
}

export class CallSignalDto {
  @IsString()
  @IsNotEmpty()
  call_hash!: string;

  @IsString()
  @IsNotEmpty()
  target_user_id!: string;

  // The WebRTC SDP answer — opaque to the server, just relayed to the target participant (bounded: calls C0).
  @IsDefined()
  @MaxJsonBytes(CALL_SIGNAL_MAX_BYTES)
  signal!: unknown;
}

export class CallIceCandidateDto {
  @IsString()
  @IsNotEmpty()
  call_hash!: string;

  @IsString()
  @IsNotEmpty()
  target_user_id!: string;

  // A WebRTC ICE candidate (or the SDP offer, which rides this event) — opaque to the server, just relayed to the
  // target participant (bounded: calls C0).
  @IsDefined()
  @MaxJsonBytes(CALL_SIGNAL_MAX_BYTES)
  signal!: unknown;
}

export class CallMediaStateDto {
  @IsString()
  @IsNotEmpty()
  call_hash!: string;

  // Full current state, not a delta — the server holds no media state of its
  // own, it just relays whatever the client currently has enabled.
  @IsBoolean()
  video_enabled!: boolean;

  @IsBoolean()
  audio_enabled!: boolean;
}

export class ListMessagesWsDto {
  @IsString()
  @IsNotEmpty()
  conversation_hash!: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  cursor?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  // Only this topic (its hash) or "general"; omit for all messages
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  topic_hash?: string;
}
