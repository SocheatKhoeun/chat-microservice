import { ApiProperty, ApiPropertyOptional, PickType } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import type { conversation_folders } from '../../../generated/prisma/client';
import { ListConversationsQueryDto } from '../conversations/conversations.model';

// A folder item as loaded by the service: its pin (null = not pinned) and conversation.
export type FolderItem = {
  pin_position: number | null;
  conversation: { id: number; hash: string };
};

// The pinned items, in pin order.
export function pinnedItems<T extends FolderItem>(items: T[]): T[] {
  return items
    .filter((item) => item.pin_position !== null)
    .sort((a, b) => a.pin_position! - b.pin_position!);
}

export class FolderDto {
  @ApiProperty({
    description: 'Folder hash.',
    example: 'f8Kd2mPq7xLa9Rt3',
  })
  hash: string;

  @ApiProperty({ example: 'Work' })
  name: string;

  @ApiPropertyOptional({ nullable: true, type: String, example: '💼' })
  emoji: string | null;

  @ApiProperty({ description: 'Order in your folder list, 1..n.', example: 1 })
  position: number;

  @ApiProperty({
    type: [String],
    description:
      'Hashes of the conversations in this folder that you are still a member of.',
  })
  conversations: string[];

  @ApiProperty({
    type: [String],
    description:
      'Hashes of this folder\'s pinned conversations, in pin order (max 5). Independent of "All chats" pins.',
  })
  pinned_conversations: string[];

  @ApiProperty({
    description:
      "Unread badge: how many of this folder's conversations have unread messages (archived and muted included).",
    example: 2,
  })
  unread_count: number;

  constructor(
    folder: Pick<
      conversation_folders,
      'hash' | 'name' | 'emoji' | 'position'
    > & {
      items: FolderItem[];
    },
    unreadCount: number,
  ) {
    this.hash = folder.hash;
    this.name = folder.name;
    this.emoji = folder.emoji;
    this.position = folder.position;
    this.conversations = folder.items.map((item) => item.conversation.hash);
    this.pinned_conversations = pinnedItems(folder.items).map(
      (item) => item.conversation.hash,
    );
    this.unread_count = unreadCount;
  }
}

export class FolderConversationsQueryDto extends PickType(
  ListConversationsQueryDto,
  ['cursor', 'take'] as const,
) {}

export class ListFoldersQueryDto {
  @ApiPropertyOptional({
    description: 'How many folders to skip.',
    default: 0,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  skip?: number;

  @ApiPropertyOptional({
    description: 'Max number of folders to return.',
    default: 20,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  take?: number;
}

export class FolderListResponseDto {
  @ApiProperty({
    description: 'Total number of your folders.',
    example: 3,
  })
  total: number;

  @ApiProperty({
    type: [FolderDto],
    description: 'Your folders, ordered by position.',
  })
  folders: FolderDto[];

  @ApiProperty({
    description:
      'Total number of unread messages in all your non-archived conversations.',
    example: 3,
  })
  all_chats_unread_count: number;

  constructor(
    total: number,
    folders: FolderDto[],
    allChatsUnreadCount: number,
  ) {
    this.total = total;
    this.folders = folders;
    this.all_chats_unread_count = allChatsUnreadCount;
  }
}

export class FolderMessageResponseDto {
  @ApiProperty({ example: 'Folder deleted!||លុបថតរួចរាល់!' })
  message: string;

  constructor(message: string) {
    this.message = message;
  }
}

export class CreateFolderDto {
  @ApiProperty({ description: '1–12 characters.', example: 'Work' })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(12)
  name!: string;

  @ApiPropertyOptional({
    description:
      'Folder icon, e.g. one emoji (max 16 characters), or null for none.',
    nullable: true,
    type: String,
    example: '💼',
  })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(16)
  emoji?: string | null;

  @ApiProperty({
    description:
      'Hashes of the conversations to put in the folder (at least 1; max set by the folder_max_conversations setting, default 100).',
    type: [String],
  })
  @IsArray()
  @ArrayMinSize(1)
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  conversations!: string[];
}

export class UpdateFolderDto {
  @ApiPropertyOptional({ description: '1–12 characters.', example: 'Office' })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(12)
  name?: string;

  @ApiPropertyOptional({
    description:
      'Folder icon (max 16 characters). Send null to remove it; omit to keep it.',
    nullable: true,
    type: String,
    example: '🏢',
  })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(16)
  emoji?: string | null;

  @ApiPropertyOptional({
    description:
      'Replaces the whole conversation list (at least 1; max set by the folder_max_conversations setting, default 100). Omit to keep it.',
    type: [String],
  })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  conversations?: string[];
}

export class AddConversationsToFolderDto {
  @ApiProperty({
    description:
      'Hashes of the conversations to add. Ones already in the folder are ignored.',
    type: [String],
  })
  @IsArray()
  @ArrayMinSize(1)
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  conversations!: string[];
}

export class ReorderFoldersDto {
  @ApiProperty({
    description:
      'All your folder hashes, each exactly once, in the new order (first = position 1).',
    type: [String],
    example: ['f8Kd2mPq7xLa9Rt3', 'a1B2c3D4e5F6g7H8'],
  })
  @IsArray()
  @ArrayMinSize(1)
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  folder_hashes!: string[];
}

export class MarkFolderReadResponseDto {
  @ApiProperty({
    description: 'How many unread messages were marked read.',
    example: 7,
  })
  marked: number;

  constructor(marked: number) {
    this.marked = marked;
  }
}
