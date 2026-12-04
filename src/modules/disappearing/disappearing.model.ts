import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsString,
  MaxLength,
  ValidateIf,
} from 'class-validator';
import { DISAPPEAR_SECONDS } from '../../common/utils/disappearing';
import { ORG_OFF_ROUND } from './disappearing.service';

/** T4: the trusted client (OMS api) sets a direct chat's timer for one of its users, after its org checks. */
export class ServerSetDisappearingDto {
  @ApiProperty({
    description: 'The member who sets it (a user of this client).',
  })
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  actor_id!: string;

  @ApiPropertyOptional({
    description:
      'Seconds: 86400 (1 day), 604800 (1 week) or 2592000 (1 month); null = off.',
    type: Number,
    nullable: true,
    enum: DISAPPEAR_SECONDS,
  })
  @ValidateIf((o: ServerSetDisappearingDto) => o.seconds !== null)
  @IsInt()
  @IsIn(DISAPPEAR_SECONDS as number[])
  seconds!: number | null;
}

/** T4: an org turned its switch off; these are its users (one batch of at most 500). */
export class ServerDisappearingOffDto {
  @ApiProperty({ type: [String], maxItems: ORG_OFF_ROUND })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(ORG_OFF_ROUND)
  @IsString({ each: true })
  @MaxLength(255, { each: true })
  user_ids!: string[];
}

export class DisappearingTimerDto {
  @ApiProperty() conversation_hash!: string;
  @ApiPropertyOptional({ type: Number, nullable: true })
  disappear_after_s!: number | null;
  @ApiPropertyOptional({ type: String, nullable: true })
  disappear_set_by!: string | null;
  @ApiPropertyOptional({ type: Date, nullable: true })
  disappear_set_at!: Date | null;
}

export class DisappearingOffResultDto {
  @ApiProperty({
    description: 'Direct chats whose timer was turned off now (0 when resent).',
  })
  cleared!: number;
}
