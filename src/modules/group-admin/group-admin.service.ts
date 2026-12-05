import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { conversation_member_role } from '../../../generated/prisma/enums';
import { PrismaService } from '../../core/services/prisma/prisma.service';
import { groupAdminEnabled } from '../../common/utils/group-admin';
import { ConversationsService } from '../conversations/conversations.service';
import type { AdminLogPageDto, AdminLogQueryDto } from './group-admin.model';

const off = () => new NotFoundException();

/** P4e: the group admin routes. Every route answers 404 while CHAT_GROUP_ADMIN is not on. */
@Injectable()
export class GroupAdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly conversations: ConversationsService,
  ) {}

  /** F9 GET v1/conversations/:hash/admin-log: the owner and the admins read it, newest first. */
  async listAdminLog(
    userId: string,
    conversationHash: string,
    query: AdminLogQueryDto,
  ): Promise<AdminLogPageDto> {
    if (!groupAdminEnabled()) throw off();
    const conversation = await this.conversations.assertMembership(
      conversationHash,
      userId,
    );
    this.conversations.assertGroupType(conversation);
    const me = conversation.members.find(
      (m) => m.user_id === userId && !m.left_at,
    );
    if (
      me?.role !== conversation_member_role.owner &&
      me?.role !== conversation_member_role.admin
    )
      throw new ForbiddenException({
        statusCode: 403,
        code: 'ADMIN_LOG_DENIED',
        message:
          'Only the group owner or an admin can read the admin log!||មានតែម្ចាស់ក្រុម ឬអ្នកគ្រប់គ្រងទេដែលអាចមើលកំណត់ហេតុអ្នកគ្រប់គ្រង!',
      });
    const limit = query.limit ?? 50;
    const rows = await this.prisma.conversation_admin_log.findMany({
      where: {
        conversation_id: conversation.id,
        ...(query.before_id ? { id: { lt: query.before_id } } : {}),
        ...(query.action ? { action: query.action } : {}),
      },
      orderBy: { id: 'desc' },
      take: limit + 1,
      select: {
        id: true,
        action: true,
        actor_id: true,
        target_user_id: true,
        details: true,
        created_at: true,
      },
    });
    const page = rows.slice(0, limit);
    return {
      data: page.map((r) => ({
        ...r,
        action: r.action as AdminLogPageDto['data'][number]['action'],
      })),
      next_before_id: rows.length > limit ? page[page.length - 1].id : null,
    };
  }
}
