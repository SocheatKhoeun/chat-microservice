import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsISO8601,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  Min,
} from 'class-validator';
import { callsC1On } from '../../common/utils/calls-flag.util';
import type {
  call_participants,
  calls,
} from '../../../generated/prisma/client';
import {
  call_participant_status,
  call_status,
  call_type,
  conversation_type,
} from '../../../generated/prisma/enums';

export class CallParticipantDto implements Pick<
  call_participants,
  'user_id' | 'status' | 'joined_at' | 'left_at'
> {
  @ApiProperty({
    description: "The participant's unique identifier in the calling system.",
  })
  user_id: string;

  @ApiProperty({
    enum: call_participant_status,
    nullable: true,
    description: 'invited, ringing, joined, left, rejected, or missed.',
  })
  status: call_participant_status | null;

  @ApiProperty({
    description:
      'When this participant was invited into the call — not necessarily when they actually joined; check `status` for that.',
  })
  joined_at: Date;

  @ApiPropertyOptional({
    description: 'When they left the call, if they did.',
    type: Date,
    nullable: true,
  })
  left_at: Date | null;

  constructor(
    participant: Pick<
      call_participants,
      'user_id' | 'status' | 'joined_at' | 'left_at'
    >,
  ) {
    this.user_id = participant.user_id;
    this.status = participant.status;
    this.joined_at = participant.joined_at;
    this.left_at = participant.left_at;
  }
}

export class CallResponseDto implements Pick<
  calls,
  | 'id'
  | 'hash'
  | 'conversation_id'
  | 'caller_id'
  | 'type'
  | 'status'
  | 'started_at'
  | 'answered_at'
  | 'ended_at'
> {
  @ApiProperty({ description: 'The internal id of the call.' })
  id: number;

  @ApiPropertyOptional({
    description: 'The public hash of the call.',
    type: String,
    nullable: true,
  })
  hash: string | null;

  @ApiProperty({
    description: 'The internal id of the conversation this call is in.',
  })
  conversation_id: number;

  @ApiProperty({
    description: "The caller's unique identifier in the calling system.",
  })
  caller_id: string;

  @ApiProperty({ enum: call_type, nullable: true })
  type: call_type | null;

  @ApiProperty({
    enum: call_status,
    nullable: true,
    description: 'ringing, active, ended, missed, rejected, or cancelled.',
  })
  status: call_status | null;

  @ApiPropertyOptional({ type: Date, nullable: true })
  started_at: Date | null;

  @ApiPropertyOptional({ type: Date, nullable: true })
  answered_at: Date | null;

  @ApiPropertyOptional({ type: Date, nullable: true })
  ended_at: Date | null;

  @ApiProperty({ type: [CallParticipantDto] })
  participants: CallParticipantDto[];

  @ApiPropertyOptional({
    description:
      'Calls C1 (CHAT_CALLS=on only): the hash of the conversation this call is in. Absent while the flag is off.',
  })
  conversation_hash?: string;

  constructor(
    call: Pick<
      calls,
      | 'id'
      | 'hash'
      | 'conversation_id'
      | 'caller_id'
      | 'type'
      | 'status'
      | 'started_at'
      | 'answered_at'
      | 'ended_at'
    > & {
      participants: Pick<
        call_participants,
        'user_id' | 'status' | 'joined_at' | 'left_at'
      >[];
      conversation?: { hash: string } | null;
    },
  ) {
    this.id = call.id;
    this.hash = call.hash;
    this.conversation_id = call.conversation_id;
    this.caller_id = call.caller_id;
    this.type = call.type;
    this.status = call.status;
    this.started_at = call.started_at;
    this.answered_at = call.answered_at;
    this.ended_at = call.ended_at;
    this.participants = call.participants.map(
      (participant) => new CallParticipantDto(participant),
    );
    // calls C1: an optional field, only with the server flag on (off = the payload the installed app knows)
    if (callsC1On() && call.conversation?.hash)
      this.conversation_hash = call.conversation.hash;
  }
}

export class IceServerDto {
  @ApiProperty({
    description:
      'A STUN or TURN server URL, e.g. "stun:turn.example.com:3478".',
  })
  urls: string;

  @ApiPropertyOptional({
    description:
      'Present only on turn:/turns: entries — a short-lived username valid until it expires (embeds the expiry timestamp; see the credential field).',
  })
  username?: string;

  @ApiPropertyOptional({
    description:
      'Present only on turn:/turns: entries — the HMAC credential paired with `username`, valid only until the embedded expiry.',
  })
  credential?: string;

  constructor(input: { urls: string; username?: string; credential?: string }) {
    this.urls = input.urls;
    if (input.username !== undefined) this.username = input.username;
    if (input.credential !== undefined) this.credential = input.credential;
  }
}

export class TurnCredentialsResponseDto {
  @ApiProperty({
    type: [IceServerDto],
    description:
      'STUN/TURN server entries to configure client-side RTCPeerConnection ICE servers.',
  })
  iceServers: IceServerDto[];

  constructor(iceServers: IceServerDto[]) {
    this.iceServers = iceServers;
  }
}

export class ListCallsQueryDto {
  @ApiPropertyOptional({
    description:
      'Return calls older than this call id (cursor-based pagination).',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  cursor?: number;

  @ApiPropertyOptional({
    description: 'Max number of calls to return.',
    default: 20,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

export class CallListResponseDto {
  @ApiProperty({ type: [CallResponseDto] })
  data: CallResponseDto[];

  @ApiPropertyOptional({
    description:
      'Pass as `cursor` to fetch the next (older) page. Null when there are no more calls.',
    type: Number,
    nullable: true,
  })
  next_cursor: number | null;

  constructor(input: { data: CallResponseDto[]; next_cursor: number | null }) {
    this.data = input.data;
    this.next_cursor = input.next_cursor;
  }
}

/** Calls C1 audit read (trusted client): which calls, by start time [from, to), newest first. */
export class AuditCallsQueryDto {
  @ApiPropertyOptional({
    description:
      'Start of the window (ISO 8601). Default: 30 days before `to`.',
  })
  @IsOptional()
  @IsISO8601({ strict: true })
  from?: string;

  @ApiPropertyOptional({
    description:
      'End of the window (ISO 8601, exclusive). Default: now. At most 366 days after `from`.',
  })
  @IsOptional()
  @IsISO8601({ strict: true })
  to?: string;

  @ApiPropertyOptional({ description: 'Only calls this user took part in.' })
  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{1,64}$/)
  user_id?: string;

  @ApiPropertyOptional({ description: 'Calls older than this call id.' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  cursor?: number;

  @ApiPropertyOptional({ default: 50 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

/** One call as metadata: who, type, outcome and times. Never media, SDP or message text. */
export class AuditCallDto {
  @ApiProperty() id: number;
  @ApiPropertyOptional({ type: String, nullable: true }) hash: string | null;
  @ApiProperty({ enum: call_type, nullable: true }) type: call_type | null;
  @ApiProperty({ enum: call_status, nullable: true })
  status: call_status | null;
  @ApiProperty({ enum: ['direct', 'group'] })
  conversation_type: 'direct' | 'group';
  @ApiProperty() caller_id: string;
  @ApiPropertyOptional({ type: Date, nullable: true })
  started_at: Date | null;
  @ApiPropertyOptional({ type: Date, nullable: true })
  answered_at: Date | null;
  @ApiPropertyOptional({ type: Date, nullable: true })
  ended_at: Date | null;
  @ApiProperty({
    description:
      'Talk time in seconds (answered to ended), 0 if never answered.',
  })
  duration_s: number;
  @ApiProperty({ type: [CallParticipantDto] })
  participants: CallParticipantDto[];

  constructor(
    call: ConstructorParameters<typeof CallResponseDto>[0] & {
      conversation?: { type: conversation_type | null } | null;
    },
  ) {
    this.id = call.id;
    this.hash = call.hash;
    this.type = call.type;
    this.status = call.status;
    this.conversation_type =
      call.conversation?.type === conversation_type.group ? 'group' : 'direct';
    this.caller_id = call.caller_id;
    this.started_at = call.started_at;
    this.answered_at = call.answered_at;
    this.ended_at = call.ended_at;
    this.duration_s =
      call.answered_at && call.ended_at
        ? Math.max(
            0,
            Math.round(
              (call.ended_at.getTime() - call.answered_at.getTime()) / 1000,
            ),
          )
        : 0;
    this.participants = call.participants.map((p) => new CallParticipantDto(p));
  }
}

export class AuditCallListDto {
  @ApiProperty({ type: [AuditCallDto] }) data: AuditCallDto[];
  @ApiPropertyOptional({ type: Number, nullable: true })
  next_cursor: number | null;
  constructor(input: { data: AuditCallDto[]; next_cursor: number | null }) {
    this.data = input.data;
    this.next_cursor = input.next_cursor;
  }
}
