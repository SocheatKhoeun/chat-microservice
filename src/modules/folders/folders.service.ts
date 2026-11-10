import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Prisma } from '../../../generated/prisma/client';
import { ChatEventsService } from '../../common/services/chat-events/chat-events.service';
import { generateHash } from '../../common/utils/generate-hash.util';
import { PrismaService } from '../../core/services/prisma/prisma.service';
import { SettingService } from '../../core/services/setting/setting.service';
import { ConversationListResponseDto } from '../conversations/conversations.model';
import { ConversationsService } from '../conversations/conversations.service';
import { MessagesService } from '../messages/messages.service';
import {
  AddConversationsToFolderDto,
  CreateFolderDto,
  FolderConversationsQueryDto,
  FolderDto,
  FolderListResponseDto,
  FolderMessageResponseDto,
  ListFoldersQueryDto,
  MarkFolderReadResponseDto,
  ReorderFoldersDto,
  UpdateFolderDto,
  pinnedItems,
} from './folders.model';

@Injectable()
export class FoldersService {
  constructor(
    private readonly prismaService: PrismaService,
    private readonly chatEventsService: ChatEventsService,
    private readonly conversationsService: ConversationsService,
    private readonly settingService: SettingService,
    private readonly messagesService: MessagesService,
  ) {}

  // List your folders by position
  async listFolders(
    currentUserId: string,
    query: ListFoldersQueryDto,
  ): Promise<FolderListResponseDto> {
    const where = { user_id: currentUserId, status: 1 };

    const [total, folders, memberships] = await Promise.all([
      this.prismaService.conversation_folders.count({ where }),
      this.prismaService.conversation_folders.findMany({
        where,
        orderBy: [{ position: 'asc' }, { id: 'asc' }],
        skip: query.skip ?? 0,
        take: query.take ?? 20,
        include: {
          items: {
            where: {
              conversation: {
                members: { some: { user_id: currentUserId, left_at: null } },
              },
            },
            orderBy: { id: 'asc' },
            select: {
              pin_position: true,
              conversation: { select: { id: true, hash: true } },
            },
          },
        },
      }),
      this.prismaService.conversation_members.findMany({
        where: { user_id: currentUserId, left_at: null },
        select: { conversation_id: true, is_archived: true },
      }),
    ]);

    // One unread query over all the user's conversations; a badge counts the
    // conversations with unread messages, like total_unread_conversations.
    const unread = await this.conversationsService.unreadCountsByConversation(
      currentUserId,
      memberships.map((m) => m.conversation_id),
    );
    const countUnread = (conversationIds: number[]) =>
      conversationIds.filter((id) => unread.has(id)).length;

    return new FolderListResponseDto(
      total,
      folders.map(
        (folder) =>
          new FolderDto(
            folder,
            countUnread(folder.items.map((item) => item.conversation.id)),
          ),
      ),
      countUnread(
        memberships.filter((m) => !m.is_archived).map((m) => m.conversation_id),
      ),
    );
  }

  // A folder's conversations, shaped like the conversation list: its pins
  // first on the first page, then the rest newest first.
  async getFolder(
    currentUserId: string,
    folderHash: string,
    query: FolderConversationsQueryDto,
  ): Promise<ConversationListResponseDto> {
    const { items } = await this.findActiveFolder(
      this.prismaService,
      currentUserId,
      folderHash,
    );

    return this.conversationsService.listConversationsWithPins(
      currentUserId,
      {
        pinned: pinnedItems(items).map((item) => item.conversation.id),
        unpinned: items
          .filter((item) => item.pin_position === null)
          .map((item) => item.conversation.id),
      },
      query,
    );
  }

  async createFolder(
    currentUserId: string,
    dto: CreateFolderDto,
  ): Promise<FolderDto> {
    const hashes = [...new Set(dto.conversations)];
    const limits = await this.settingService.getFolderLimits();
    if (hashes.length > limits.maxConversations)
      throw new BadRequestException(
        'A folder can have at most 100 conversations!||ថតអាចមានការសន្ទនាបានច្រើនបំផុត ១០០!',
      );

    const folder = await this.prismaService.$transaction(async (tx) => {
      const active = await tx.conversation_folders.aggregate({
        where: { user_id: currentUserId, status: 1 },
        _count: { _all: true },
        _max: { position: true },
      });

      if (active._count._all >= limits.maxFolders)
        throw new BadRequestException(
          'You can have at most 10 folders!||អ្នកអាចមានថតបានច្រើនបំផុត ១០!',
        );

      const ids = await this.resolveConversationHashes(
        tx,
        currentUserId,
        hashes,
      );

      return tx.conversation_folders.create({
        data: {
          hash: generateHash(),
          user_id: currentUserId,
          name: dto.name,
          emoji: dto.emoji ?? null,
          position: (active._max.position ?? 0) + 1,
          items: {
            create: hashes.map((hash) => ({
              conversation_id: ids.get(hash)!,
            })),
          },
        },
        include: {
          items: {
            where: {
              conversation: {
                members: { some: { user_id: currentUserId, left_at: null } },
              },
            },
            orderBy: { id: 'asc' },
            select: {
              pin_position: true,
              conversation: { select: { id: true, hash: true } },
            },
          },
        },
      });
    });

    this.notifyFoldersUpdated(currentUserId);
    const unread = await this.conversationsService.unreadCountsByConversation(
      currentUserId,
      folder.items.map((item) => item.conversation.id),
    );
    return new FolderDto(folder, unread.size);
  }

  async updateFolder(
    currentUserId: string,
    folderHash: string,
    dto: UpdateFolderDto,
  ): Promise<FolderDto> {
    if (dto.conversations) {
      const { maxConversations } = await this.settingService.getFolderLimits();
      if (new Set(dto.conversations).size > maxConversations)
        throw new BadRequestException(
          'A folder can have at most 100 conversations!||ថតអាចមានការសន្ទនាបានច្រើនបំផុត ១០០!',
        );
    }

    const updated = await this.prismaService.$transaction(async (tx) => {
      const folder = await this.findActiveFolder(tx, currentUserId, folderHash);

      if (dto.conversations) {
        const ids = [
          ...(
            await this.resolveConversationHashes(tx, currentUserId, [
              ...new Set(dto.conversations),
            ])
          ).values(),
        ];

        // Replace the list. Kept conversations keep their row and pin;
        // removed ones lose both.
        await tx.conversation_folder_items.deleteMany({
          where: { folder_id: folder.id, conversation_id: { notIn: ids } },
        });
        await tx.conversation_folder_items.createMany({
          data: ids.map((conversation_id) => ({
            folder_id: folder.id,
            conversation_id,
          })),
          skipDuplicates: true,
        });
      }

      return tx.conversation_folders.update({
        where: { id: folder.id },
        data: { name: dto.name, emoji: dto.emoji },
        include: {
          items: {
            where: {
              conversation: {
                members: { some: { user_id: currentUserId, left_at: null } },
              },
            },
            orderBy: { id: 'asc' },
            select: {
              pin_position: true,
              conversation: { select: { id: true, hash: true } },
            },
          },
        },
      });
    });

    this.notifyFoldersUpdated(currentUserId);
    const unread = await this.conversationsService.unreadCountsByConversation(
      currentUserId,
      updated.items.map((item) => item.conversation.id),
    );
    return new FolderDto(updated, unread.size);
  }

  // Set the order of all your folders. The list must name each of your active
  // folders exactly once; positions become 1..n in that order.
  async reorderFolders(
    currentUserId: string,
    dto: ReorderFoldersDto,
  ): Promise<FolderListResponseDto> {
    const total = await this.prismaService.$transaction(async (tx) => {
      const folders = await tx.conversation_folders.findMany({
        where: { user_id: currentUserId, status: 1 },
        select: { id: true, hash: true, position: true },
      });
      const byHash = new Map(folders.map((folder) => [folder.hash, folder]));

      if (
        dto.folder_hashes.length !== folders.length ||
        new Set(dto.folder_hashes).size !== dto.folder_hashes.length ||
        dto.folder_hashes.some((hash) => !byHash.has(hash))
      )
        throw new BadRequestException(
          'Folder order must list each of your folders once!||លំដាប់ថតត្រូវរាយថតរបស់អ្នកនីមួយៗតែម្តង!',
        );

      for (const [index, hash] of dto.folder_hashes.entries()) {
        const folder = byHash.get(hash)!;
        if (folder.position !== index + 1)
          await tx.conversation_folders.update({
            where: { id: folder.id },
            data: { position: index + 1 },
          });
      }
      return folders.length;
    });

    this.notifyFoldersUpdated(currentUserId);
    return this.listFolders(currentUserId, { skip: 0, take: total });
  }

  // Delete a folder (soft delete). Its conversations are not touched.
  async deleteFolder(
    currentUserId: string,
    folderHash: string,
  ): Promise<FolderMessageResponseDto> {
    await this.prismaService.$transaction(async (tx) => {
      const folder = await this.findActiveFolder(tx, currentUserId, folderHash);

      await tx.conversation_folders.update({
        where: { id: folder.id },
        data: { status: 0 },
      });

      // Re-pack positions 1..n
      const remaining = await tx.conversation_folders.findMany({
        where: { user_id: currentUserId, status: 1 },
        orderBy: [{ position: 'asc' }, { id: 'asc' }],
        select: { id: true, position: true },
      });
      for (const [index, row] of remaining.entries()) {
        if (row.position !== index + 1)
          await tx.conversation_folders.update({
            where: { id: row.id },
            data: { position: index + 1 },
          });
      }
    });

    this.notifyFoldersUpdated(currentUserId);
    return new FolderMessageResponseDto('Folder deleted!||លុបថតរួចរាល់!');
  }

  async addConversations(
    currentUserId: string,
    folderHash: string,
    dto: AddConversationsToFolderDto,
  ): Promise<FolderDto> {
    const { maxConversations } = await this.settingService.getFolderLimits();

    const updated = await this.prismaService.$transaction(async (tx) => {
      const folder = await this.findActiveFolder(tx, currentUserId, folderHash);
      const ids = await this.resolveConversationHashes(tx, currentUserId, [
        ...new Set(dto.conversations),
      ]);

      const existing = await tx.conversation_folder_items.findMany({
        where: { folder_id: folder.id },
        select: { conversation_id: true },
      });
      const total = new Set([
        ...existing.map((row) => row.conversation_id),
        ...ids.values(),
      ]).size;

      if (total > maxConversations)
        throw new BadRequestException(
          'A folder can have at most 100 conversations!||ថតអាចមានការសន្ទនាបានច្រើនបំផុត ១០០!',
        );

      await tx.conversation_folder_items.createMany({
        data: [...ids.values()].map((conversation_id) => ({
          folder_id: folder.id,
          conversation_id,
        })),
        skipDuplicates: true,
      });

      return tx.conversation_folders.findUniqueOrThrow({
        where: { id: folder.id },
        include: {
          items: {
            where: {
              conversation: {
                members: { some: { user_id: currentUserId, left_at: null } },
              },
            },
            orderBy: { id: 'asc' },
            select: {
              pin_position: true,
              conversation: { select: { id: true, hash: true } },
            },
          },
        },
      });
    });

    this.notifyFoldersUpdated(currentUserId);
    const unread = await this.conversationsService.unreadCountsByConversation(
      currentUserId,
      updated.items.map((item) => item.conversation.id),
    );
    return new FolderDto(updated, unread.size);
  }

  // Pin a conversation in this folder only, on top of the folder's other pins
  // (max 5). "All chats" pins are not touched. Already pinned: no change.
  async pinConversation(
    currentUserId: string,
    folderHash: string,
    conversationHash: string,
  ): Promise<FolderMessageResponseDto> {
    await this.prismaService.$transaction(async (tx) => {
      const folder = await this.findActiveFolder(tx, currentUserId, folderHash);
      const item = folder.items.find(
        (row) => row.conversation.hash === conversationHash,
      );

      if (!item)
        throw new NotFoundException(
          'Conversation not found!||រកមិនឃើញការសន្ទនា!',
        );
      if (item.pin_position !== null) return;

      const pinned = pinnedItems(folder.items);
      if (pinned.length >= 5)
        throw new BadRequestException(
          'You can pin up to 5 conversations that are in this folder!||អ្នកអាចខ្ទាស់ការសន្ទនាដែលមានក្នុងថតនេះបានច្រើនបំផុត ៥!',
        );

      // New pin goes to 1; the folder's other pins move down one
      for (const [index, row] of [item, ...pinned].entries())
        await tx.conversation_folder_items.updateMany({
          where: { folder_id: folder.id, conversation_id: row.conversation.id },
          data: { pin_position: index + 1 },
        });
    });

    this.notifyFoldersUpdated(currentUserId);
    return new FolderMessageResponseDto(
      'Conversation pinned!||បានខ្ទាស់ការសន្ទនារួចរាល់!',
    );
  }

  // Unpin a conversation in this folder; its other pins keep their order.
  // Not pinned: no change.
  async unpinConversation(
    currentUserId: string,
    folderHash: string,
    conversationHash: string,
  ): Promise<FolderMessageResponseDto> {
    await this.prismaService.$transaction(async (tx) => {
      const folder = await this.findActiveFolder(tx, currentUserId, folderHash);
      const item = folder.items.find(
        (row) => row.conversation.hash === conversationHash,
      );

      if (!item)
        throw new NotFoundException(
          'Conversation not found!||រកមិនឃើញការសន្ទនា!',
        );
      if (item.pin_position === null) return;

      await tx.conversation_folder_items.updateMany({
        where: { folder_id: folder.id, conversation_id: item.conversation.id },
        data: { pin_position: null },
      });

      // Close the gap: the remaining pins become 1..n in the same order
      const rest = pinnedItems(folder.items).filter((row) => row !== item);
      for (const [index, row] of rest.entries())
        if (row.pin_position !== index + 1)
          await tx.conversation_folder_items.updateMany({
            where: {
              folder_id: folder.id,
              conversation_id: row.conversation.id,
            },
            data: { pin_position: index + 1 },
          });
    });

    this.notifyFoldersUpdated(currentUserId);
    return new FolderMessageResponseDto(
      'Conversation unpinned!||បានដោះខ្ទាស់ការសន្ទនារួចរាល់!',
    );
  }

  // Remove one conversation (and its pin) from a folder.
  async removeConversation(
    currentUserId: string,
    folderHash: string,
    conversationHash: string,
  ): Promise<FolderMessageResponseDto> {
    await this.prismaService.$transaction(async (tx) => {
      const folder = await this.findActiveFolder(tx, currentUserId, folderHash);
      const items = await tx.conversation_folder_items.findMany({
        where: { folder_id: folder.id },
        select: { id: true, conversation: { select: { hash: true } } },
      });
      const item = items.find(
        (row) => row.conversation.hash === conversationHash,
      );

      if (!item)
        throw new NotFoundException(
          'Conversation not found!||រកមិនឃើញការសន្ទនា!',
        );
      if (items.length === 1)
        throw new BadRequestException(
          'A folder must include at least one conversation!||ថតត្រូវមានការសន្ទនាយ៉ាងហោចណាស់មួយ!',
        );

      await tx.conversation_folder_items.delete({ where: { id: item.id } });
    });

    this.notifyFoldersUpdated(currentUserId);
    return new FolderMessageResponseDto(
      'Conversation removed from folder!||បានដកការសន្ទនាចេញពីថតរួចរាល់!',
    );
  }

  // Mark every unread conversation in a folder as read. Each one goes through
  // markConversationRead, so senders get message:read as usual.
  async markFolderRead(
    currentUserId: string,
    folderHash: string,
  ): Promise<MarkFolderReadResponseDto> {
    const folder = await this.findActiveFolder(
      this.prismaService,
      currentUserId,
      folderHash,
    );
    const unread = await this.conversationsService.unreadCountsByConversation(
      currentUserId,
      folder.items.map((item) => item.conversation.id),
    );

    let marked = 0;
    for (const item of folder.items) {
      if (!unread.has(item.conversation.id)) continue;
      const result = await this.messagesService.markConversationRead(
        currentUserId,
        item.conversation.hash,
      );
      marked += result.read_count;
    }

    return new MarkFolderReadResponseDto(marked);
  }

  // { hash -> id } for conversations the user is an active member of, else 404
  private async resolveConversationHashes(
    tx: Prisma.TransactionClient,
    currentUserId: string,
    hashes: string[],
  ): Promise<Map<string, number>> {
    const memberships = await tx.conversation_members.findMany({
      where: {
        user_id: currentUserId,
        left_at: null,
        conversation: { hash: { in: hashes } },
      },
      select: { conversation: { select: { id: true, hash: true } } },
    });
    const ids = new Map(
      memberships.map(({ conversation }) => [
        conversation.hash,
        conversation.id,
      ]),
    );

    if (hashes.some((hash) => !ids.has(hash)))
      throw new NotFoundException(
        'Conversation not found!||រកមិនឃើញការសន្ទនា!',
      );

    return ids;
  }

  // Active folder owned by the user, with its active items, else 404
  private async findActiveFolder(
    client: Prisma.TransactionClient,
    currentUserId: string,
    folderHash: string,
  ) {
    const folder = await client.conversation_folders.findFirst({
      where: { hash: folderHash, user_id: currentUserId, status: 1 },
      include: {
        items: {
          where: {
            conversation: {
              members: { some: { user_id: currentUserId, left_at: null } },
            },
          },
          orderBy: { id: 'asc' },
          select: {
            pin_position: true,
            conversation: { select: { id: true, hash: true } },
          },
        },
      },
    });

    if (!folder) throw new NotFoundException('Folder not found!||រកមិនឃើញថត!');

    return folder;
  }

  // Tell the user's other devices to refetch their folders
  private notifyFoldersUpdated(currentUserId: string): void {
    this.chatEventsService.safeBroadcast(() =>
      this.chatEventsService.notifyUser(currentUserId, 'folders:updated', {}),
    );
  }
}
