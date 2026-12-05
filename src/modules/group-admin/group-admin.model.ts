import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsDefined,
  IsIn,
  IsISO8601,
  IsInt,
  IsObject,
  IsOptional,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';
import {
  ADMIN_LOG_ACTIONS,
  type AdminLogAction,
  type AdminRight,
  type MemberPerm,
  SLOW_MODE_STEPS,
} from '../../common/utils/group-admin';

export class AdminLogQueryDto {
  @ApiPropertyOptional({
    description:
      'Rows older than this id (the next_before_id of the last page).',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  before_id?: number;

  @ApiPropertyOptional({ minimum: 1, maximum: 100, default: 50 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @ApiPropertyOptional({ enum: ADMIN_LOG_ACTIONS })
  @IsOptional()
  @IsIn(ADMIN_LOG_ACTIONS)
  action?: AdminLogAction;
}

export class AdminLogEntryDto {
  @ApiProperty() id!: number;
  @ApiProperty({ enum: ADMIN_LOG_ACTIONS }) action!: AdminLogAction;
  @ApiProperty() actor_id!: string;
  @ApiProperty({ nullable: true, type: String })
  target_user_id!: string | null;
  @ApiProperty({
    nullable: true,
    description: 'Ids and old/new values only, never message text.',
  })
  details!: unknown;
  @ApiProperty() created_at!: Date;
}

export class AdminLogPageDto {
  @ApiProperty({ type: [AdminLogEntryDto] }) data!: AdminLogEntryDto[];
  @ApiProperty({ nullable: true, type: Number })
  next_before_id!: number | null;
}

/* ---------- F3 ---------- */

/** {key: bool} bodies: booleans only (else 400); unknown keys are dropped by the global whitelist pipe. */
export class AdminRightsPatchDto {
  @ApiPropertyOptional() @IsOptional() @IsBoolean() change_info?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() delete_messages?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() ban_users?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() invite_users?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() pin_messages?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() manage_topics?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() add_admins?: boolean;
}

export class MemberPermsPatchDto {
  @ApiPropertyOptional() @IsOptional() @IsBoolean() send_messages?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() send_media?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() send_stickers?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() send_polls?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() embed_links?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() pin_messages?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() invite_users?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() change_info?: boolean;
}

export class SetAdminRightsDto {
  @ApiProperty({ type: AdminRightsPatchDto })
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => AdminRightsPatchDto)
  rights!: AdminRightsPatchDto;
}

export class SetMemberPermsDto {
  @ApiProperty({ type: MemberPermsPatchDto })
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => MemberPermsPatchDto)
  permissions!: MemberPermsPatchDto;
}

export type RightsMap = Record<AdminRight, boolean>;
export type PermsMap = Record<MemberPerm, boolean>;

export class GroupAdminViewDto {
  @ApiProperty({ description: 'What plain members may do (every key).' })
  permissions!: PermsMap;
  @ApiProperty({ description: '0 = off.' }) slow_mode_s!: number;
  @ApiProperty() my_role!: string;
  @ApiProperty({ description: 'My admin rights (all false for a member).' })
  my_rights!: RightsMap;
  @ApiProperty({
    description: 'What I may send/do now (a restriction applied).',
  })
  my_permissions!: PermsMap;
  @ApiProperty({ nullable: true, type: Date })
  my_restricted_until!: Date | null;
  @ApiProperty({ description: 'Seconds until I may send again (0 = now).' })
  my_slow_mode_wait_s!: number;
}

export class MemberRightsDto {
  @ApiProperty() user_id!: string;
  @ApiProperty() role!: string;
  @ApiProperty() rights!: RightsMap;
}

/* ---------- F10 ---------- */

export class BanDto {
  @ApiPropertyOptional({
    nullable: true,
    type: String,
    description:
      'ISO time the ban ends (30 s to 366 days ahead); absent/null = for good.',
  })
  @IsOptional()
  @IsISO8601({ strict: true })
  until?: string | null;
}

export class RestrictDto {
  @ApiProperty({
    type: MemberPermsPatchDto,
    description:
      'false = taken away; true or absent = left as the group allows. No false = the restriction is lifted.',
  })
  @IsDefined()
  @IsObject()
  @ValidateNested()
  @Type(() => MemberPermsPatchDto)
  permissions!: MemberPermsPatchDto;

  @ApiPropertyOptional({ nullable: true, type: String })
  @IsOptional()
  @IsISO8601({ strict: true })
  until?: string | null;
}

export class BanViewDto {
  @ApiProperty() user_id!: string;
  @ApiProperty({ nullable: true, type: String }) banned_by!: string | null;
  @ApiProperty() banned_at!: Date;
  @ApiProperty({ nullable: true, type: Date }) banned_until!: Date | null;
}

export class RestrictionViewDto {
  @ApiProperty() user_id!: string;
  @ApiProperty({ description: 'false = taken away by the restriction.' })
  permissions!: PermsMap;
  @ApiProperty({ nullable: true, type: Date }) until!: Date | null;
}

/* ---------- F5 ---------- */

export class SlowModeDto {
  @ApiProperty({
    enum: SLOW_MODE_STEPS,
    description: 'Seconds a plain member waits between sends; 0 = off.',
  })
  @IsInt()
  @IsIn(SLOW_MODE_STEPS as unknown as number[])
  seconds!: number;
}
