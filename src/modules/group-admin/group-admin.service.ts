import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { conversation_member_role } from '../../../generated/prisma/enums';
import { PrismaService } from '../../core/services/prisma/prisma.service';
import {
  ADMIN_RIGHTS,
  DEFAULT_ADMIN_RIGHTS,
  DEFAULT_MEMBER_PERMS,
  MEMBER_PERMS,
  deniedNow,
  groupAdminEnabled,
  patchMask,
  permsOf,
  permsView,
  rightBit,
  rightsOf,
  rightsView,
  runWithAdminLog,
} from '../../common/utils/group-admin';
import { ChatEventsService } from '../../common/services/chat-events/chat-events.service';
import { ConversationsService } from '../conversations/conversations.service';
import type {
  AdminLogPageDto,
  AdminLogQueryDto,
  AdminRightsPatchDto,
  GroupAdminViewDto,
  MemberPermsPatchDto,
  MemberRightsDto,
  PermsMap,
} from './group-admin.model';

type Conversation = Awaited<
  ReturnType<ConversationsService['assertMembership']>
>;
type Member = Conversation['members'][number];

const off = () => new NotFoundException();

/** P4e: the group admin routes. Every route answers 404 while CHAT_GROUP_ADMIN is not on. */
@Injectable()
export class GroupAdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly conversations: ConversationsService,
    private readonly events: ChatEventsService,
  ) {}

  /** Flag, membership and group: every route starts here. */
  private async group(userId: string, conversationHash: string) {
    if (!groupAdminEnabled()) throw off();
    const conversation = await this.conversations.assertMembership(
      conversationHash,
      userId,
    );
    this.conversations.assertGroupType(conversation);
    const me = conversation.members.find(
      (m) => m.user_id === userId && !m.left_at,
    ) as Member;
    return { conversation, me };
  }

  private activeIds(conversation: Conversation): string[] {
    return conversation.members.filter((m) => !m.left_at).map((m) => m.user_id);
  }

  private broadcast(
    conversation: Conversation,
    event: string,
    payload: object,
  ) {
    this.events.safeBroadcast(() =>
      this.events.broadcastToConversation(
        conversation.hash,
        this.activeIds(conversation),
        event,
        { conversation_hash: conversation.hash, ...payload },
      ),
    );
  }

  /** F3 GET v1/conversations/:hash/admin: the group's permissions and my own rights (any member). */
  async adminView(
    userId: string,
    conversationHash: string,
    now: Date = new Date(),
  ): Promise<GroupAdminViewDto> {
    const { conversation, me } = await this.group(userId, conversationHash);
    const ext = conversation as Conversation & { slow_mode_s?: number | null };
    const mine = me as Member & {
      restricted_until?: Date | null;
      last_sent_at?: Date | null;
    };
    const slow = ext.slow_mode_s ?? 0;
    const plain = me.role === conversation_member_role.member;
    const wait =
      plain && slow && mine.last_sent_at
        ? Math.max(
            0,
            Math.ceil(
              (mine.last_sent_at.getTime() + slow * 1000 - now.getTime()) /
                1000,
            ),
          )
        : 0;
    return {
      permissions: permsView(conversation.member_perms ?? DEFAULT_MEMBER_PERMS),
      slow_mode_s: slow,
      my_role: me.role ?? conversation_member_role.member,
      my_rights: rightsView(rightsOf(me)),
      my_permissions: permsView(permsOf(conversation, me, now)),
      my_restricted_until:
        deniedNow(mine, now) && mine.restricted_until
          ? mine.restricted_until
          : null,
      my_slow_mode_wait_s: wait,
    };
  }

  /** F3 PUT v1/conversations/:hash/permissions: what plain members may do (needs ban_users). */
  async setMemberPerms(
    userId: string,
    conversationHash: string,
    patch: MemberPermsPatchDto,
  ): Promise<{ permissions: PermsMap }> {
    const { conversation } = await this.group(userId, conversationHash);
    this.conversations.assertGroupRight(conversation, userId, 'ban_users');
    const before = conversation.member_perms ?? DEFAULT_MEMBER_PERMS;
    const after = patchMask(MEMBER_PERMS, before, { ...patch });
    if (after !== before)
      await runWithAdminLog(
        this.prisma,
        (db) =>
          db.conversations.update({
            where: { id: conversation.id },
            data: { member_perms: after },
          }),
        () => ({
          conversation_id: conversation.id,
          actor_id: userId,
          action: 'permissions_changed',
          details: { old: permsView(before), new: permsView(after) },
        }),
      );
    const permissions = permsView(after);
    if (after !== before)
      this.broadcast(conversation, 'group:permissions_updated', {
        permissions,
        slow_mode_s:
          (conversation as { slow_mode_s?: number | null }).slow_mode_s ?? 0,
      });
    return { permissions };
  }

  /**
   * F3 PUT v1/conversations/:hash/members/:user_id/admin-rights: an admin's rights. The owner edits any admin; an
   * admin with add_admins only admins they promoted, and only with rights they hold themselves.
   */
  async setAdminRights(
    userId: string,
    conversationHash: string,
    targetUserId: string,
    patch: AdminRightsPatchDto,
  ): Promise<MemberRightsDto> {
    const { conversation, me } = await this.group(userId, conversationHash);
    const isOwner = me.role === conversation_member_role.owner;
    const mine = rightsOf(me);
    if (!isOwner && (mine & rightBit('add_admins')) === 0)
      throw new ForbiddenException({
        statusCode: 403,
        code: 'GROUP_RIGHT_DENIED',
        right: 'add_admins',
        message:
          "You don't have the right to do this in this group!||អ្នកមិនមានសិទ្ធិធ្វើវាក្នុងក្រុមនេះទេ!",
      });
    if (targetUserId === userId)
      throw new BadRequestException({
        statusCode: 400,
        code: 'RIGHTS_SELF',
        message:
          "You can't change your own rights!||អ្នកមិនអាចផ្លាស់ប្តូរសិទ្ធិខ្លួនឯងបានទេ!",
      });
    const target = conversation.members.find(
      (m) => m.user_id === targetUserId && !m.left_at,
    );
    if (!target)
      throw new NotFoundException(
        'That user is not a member of this group!||អ្នកប្រើប្រាស់នេះមិនមែនជាសមាជិកនៃក្រុមនេះទេ!',
      );
    if (target.role !== conversation_member_role.admin)
      throw new BadRequestException({
        statusCode: 400,
        code: 'RIGHTS_NOT_ADMIN',
        message:
          'Only an admin has admin rights!||មានតែអ្នកគ្រប់គ្រងទេដែលមានសិទ្ធិអ្នកគ្រប់គ្រង!',
      });
    if (!isOwner && target.promoted_by !== userId)
      throw new ForbiddenException({
        statusCode: 403,
        code: 'ROLE_TARGET_DENIED',
        message:
          'You can only change admins you promoted!||អ្នកអាចផ្លាស់ប្តូរបានតែអ្នកគ្រប់គ្រងដែលអ្នកបានតែងតាំងប៉ុណ្ណោះ!',
      });
    const before = target.admin_rights ?? DEFAULT_ADMIN_RIGHTS;
    const after = patchMask(ADMIN_RIGHTS, before, { ...patch });
    // an admin may hand on (or take away) only rights they hold themselves
    if (!isOwner && ((before ^ after) & ~mine) !== 0)
      throw new ForbiddenException({
        statusCode: 403,
        code: 'RIGHTS_ABOVE_OWN',
        message:
          "You can't give a right you don't have!||អ្នកមិនអាចផ្តល់សិទ្ធិដែលអ្នកមិនមានបានទេ!",
      });
    if (after !== before)
      await runWithAdminLog(
        this.prisma,
        (db) =>
          db.conversation_members.update({
            where: { id: target.id },
            data: { admin_rights: after },
          }),
        () => ({
          conversation_id: conversation.id,
          actor_id: userId,
          action: 'admin_rights_changed',
          target_user_id: targetUserId,
          details: { old: rightsView(before), new: rightsView(after) },
        }),
      );
    const rights = rightsView(after);
    if (after !== before)
      this.broadcast(conversation, 'member:rights_updated', {
        user_id: targetUserId,
        rights,
      });
    return { user_id: targetUserId, role: target.role, rights };
  }

  /** F9 GET v1/conversations/:hash/admin-log: the owner and the admins read it, newest first. */
  async listAdminLog(
    userId: string,
    conversationHash: string,
    query: AdminLogQueryDto,
  ): Promise<AdminLogPageDto> {
    const { conversation, me } = await this.group(userId, conversationHash);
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
