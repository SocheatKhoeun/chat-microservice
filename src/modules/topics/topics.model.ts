import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import type { conversation_topics } from '../../../generated/prisma/client';
import { MessageResponseDto } from '../messages/messages.model';

export class TopicDto {
  @ApiProperty({ description: 'Topic id; matches `topic_id` on messages.' })
  id: number;

  @ApiProperty({ example: 'kP3sQ9vLm2XaT7Rd' })
  hash: string;

  @ApiProperty({ example: 'Announcements' })
  name: string;

  @ApiPropertyOptional({ nullable: true, type: String, example: '📢' })
  emoji: string | null;

  @ApiProperty({
    description: 'Closed topics: only the owner and admins can post.',
  })
  is_closed: boolean;

  @ApiProperty({ description: 'User id of who created the topic.' })
  created_by: string;

  @ApiProperty()
  created_at: Date;

  @ApiProperty()
  updated_at: Date;

  @ApiPropertyOptional({ type: MessageResponseDto, nullable: true })
  last_message: MessageResponseDto | null;

  @ApiProperty({ description: 'Your unread messages in this topic.' })
  unread_count: number;

  constructor(
    topic: Pick<
      conversation_topics,
      | 'id'
      | 'hash'
      | 'name'
      | 'emoji'
      | 'is_closed'
      | 'created_by'
      | 'created_at'
      | 'updated_at'
    >,
    lastMessage: MessageResponseDto | null,
    unreadCount: number,
  ) {
    this.id = topic.id;
    this.hash = topic.hash;
    this.name = topic.name;
    this.emoji = topic.emoji;
    this.is_closed = topic.is_closed;
    this.created_by = topic.created_by;
    this.created_at = topic.created_at;
    this.updated_at = topic.updated_at;
    this.last_message = lastMessage;
    this.unread_count = unreadCount;
  }
}

export class GeneralTopicDto {
  @ApiPropertyOptional({ type: MessageResponseDto, nullable: true })
  last_message: MessageResponseDto | null;

  @ApiProperty({ description: 'Your unread messages outside any topic.' })
  unread_count: number;

  constructor(lastMessage: MessageResponseDto | null, unreadCount: number) {
    this.last_message = lastMessage;
    this.unread_count = unreadCount;
  }
}

export class TopicListResponseDto {
  @ApiProperty({
    type: GeneralTopicDto,
    description: 'Messages outside any topic (topic_id null).',
  })
  general: GeneralTopicDto;

  @ApiProperty({
    type: [TopicDto],
    description: 'Topics, most recent activity first.',
  })
  data: TopicDto[];

  constructor(general: GeneralTopicDto, data: TopicDto[]) {
    this.general = general;
    this.data = data;
  }
}

export class TopicMessageResponseDto {
  @ApiProperty({ example: 'Topic deleted!||លុបប្រធានបទរួចរាល់!' })
  message: string;

  constructor(message: string) {
    this.message = message;
  }
}

export class CreateTopicDto {
  @ApiProperty({ description: '1–128 characters.', example: 'Announcements' })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  name!: string;

  @ApiPropertyOptional({
    description: 'Topic icon, e.g. one emoji (max 16 characters).',
    nullable: true,
    type: String,
    example: '📢',
  })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(16)
  emoji?: string | null;
}

export class UpdateTopicDto {
  @ApiPropertyOptional({ description: '1–128 characters.', example: 'News' })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  name?: string;

  @ApiPropertyOptional({
    description: 'Send null to remove the emoji; omit to keep it.',
    nullable: true,
    type: String,
    example: '📰',
  })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(16)
  emoji?: string | null;

  @ApiPropertyOptional({
    description: 'Close (true) or reopen (false) the topic.',
  })
  @IsOptional()
  @IsBoolean()
  is_closed?: boolean;
}
