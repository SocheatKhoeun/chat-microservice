import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';
import {
  ADMIN_LOG_ACTIONS,
  type AdminLogAction,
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
