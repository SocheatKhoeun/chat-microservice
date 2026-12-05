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
  ALL_MEMBER_PERMS,
  BAN_MAX_MS,
  BAN_MIN_MS,
  DEFAULT_ADMIN_RIGHTS,
  DEFAULT_MEMBER_PERMS,
  MEMBER_PERMS,
  deniedNow,
  groupAdminEnabled,
  isBannedNow,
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
  BanViewDto,
  GroupAdminViewDto,
  MemberPermsPatchDto,
  MemberRightsDto,
  PermsMap,
  RestrictionViewDto,
} from './group-admin.model';

type Conversation = Awaited<
  ReturnType<ConversationsService['assertMembership']>
>;
type Member = Conversation['members'][number];

const off = () => new NotFoundException();

const denied = (code: string, message: string) =>
  new ForbiddenException({ statusCode: 403, code, message });

/** F10: until (ISO) → a date 30 s to 366 days ahead; absent/null = for good. */
export function parseUntil(
  until: string | null | undefined,
  now: Date = new Date(),
): Date | null {
  if (until === undefined || until === null) return null;
  const t = new Date(until);
  const ahead = t.getTime() - now.getTime();
  if (Number.isNaN(ahead) || ahead < BAN_MIN_MS || ahead > BAN_MAX_MS)
    throw new BadRequestException({
      statusCode: 400,
      code: 'UNTIL_INVALID',
      message:
        'The end time must be 30 seconds to 366 days ahead!||ពេលបញ្ចប់ត្រូវនៅចន្លោះ ៣០ វិនាទី ដល់ ៣៦៦ ថ្ងៃខាងមុខ!',
    });
  return t;
}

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
    const slow = conversation.slow_mode_s ?? 0;
    const plain = me.role === conversation_member_role.member;
    const wait =
      plain && slow && me.last_sent_at
        ? Math.max(
            0,
            Math.ceil(
              (me.last_sent_at.getTime() + slow * 1000 - now.getTime()) / 1000,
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
        deniedNow(me, now) && me.restricted_until ? me.restricted_until : null,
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
        slow_mode_s: conversation.slow_mode_s ?? 0,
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

  /** F5 PUT v1/conversations/:hash/slow-mode: the wait between a plain member's sends; 0 = off (needs ban_users). */
  async setSlowMode(
    userId: string,
    conversationHash: string,
    seconds: number,
  ): Promise<{ slow_mode_s: number }> {
    const { conversation } = await this.group(userId, conversationHash);
    this.conversations.assertGroupRight(conversation, userId, 'ban_users');
    const before = conversation.slow_mode_s ?? 0;
    if (seconds !== before) {
      await runWithAdminLog(
        this.prisma,
        (db) =>
          db.conversations.update({
            where: { id: conversation.id },
            data: { slow_mode_s: seconds || null },
          }),
        () => ({
          conversation_id: conversation.id,
          actor_id: userId,
          action: 'slow_mode_changed',
          details: { old: before, new: seconds },
        }),
      );
      this.broadcast(conversation, 'group:permissions_updated', {
        permissions: permsView(
          conversation.member_perms ?? DEFAULT_MEMBER_PERMS,
        ),
        slow_mode_s: seconds,
      });
    }
    return { slow_mode_s: seconds };
  }

  /* ---------- F10: ban and restrict ---------- */

  /** The owner acts on anyone but the owner; an admin only on members and on admins they promoted. */
  private assertOver(me: Member, target: Member, code: string): void {
    const ok =
      target.role !== conversation_member_role.owner &&
      (me.role === conversation_member_role.owner ||
        target.role !== conversation_member_role.admin ||
        target.promoted_by === me.user_id);
    if (!ok)
      throw denied(
        code,
        "You can't do this to the group owner or an admin above you!||អ្នកមិនអាចធ្វើវាចំពោះម្ចាស់ក្រុម ឬអ្នកគ្រប់គ្រងខ្ពស់ជាងអ្នកបានទេ!",
      );
  }

  private owners(conversation: Conversation): string[] {
    return conversation.members
      .filter(
        (m) =>
          !m.left_at &&
          (m.role === conversation_member_role.owner ||
            m.role === conversation_member_role.admin),
      )
      .map((m) => m.user_id);
  }

  /**
   * F10 POST v1/conversations/:hash/bans/:user_id: out of the group (if still in) and not to be added back until
   * the ban ends. A former member can be banned too. Needs ban_users. Banning again changes only the end time.
   */
  async ban(
    userId: string,
    conversationHash: string,
    targetUserId: string,
    until: string | null | undefined,
    now: Date = new Date(),
  ): Promise<BanViewDto> {
    const { conversation, me } = await this.group(userId, conversationHash);
    this.conversations.assertGroupRight(conversation, userId, 'ban_users');
    if (targetUserId === userId)
      throw new BadRequestException({
        statusCode: 400,
        code: 'BAN_SELF',
        message: "You can't ban yourself!||អ្នកមិនអាចហាមឃាត់ខ្លួនឯងបានទេ!",
      });
    const target = conversation.members.find((m) => m.user_id === targetUserId);
    if (!target)
      throw new NotFoundException(
        'That user was never a member of this group!||អ្នកប្រើប្រាស់នេះមិនដែលជាសមាជិកនៃក្រុមនេះទេ!',
      );
    const active = !target.left_at;
    if (active) this.assertOver(me, target, 'BAN_TARGET_DENIED');
    const end = parseUntil(until, now);
    const already = isBannedNow(target, now);
    const bannedAt = already ? (target.banned_at as Date) : now;
    await runWithAdminLog(
      this.prisma,
      (db) =>
        db.conversation_members.update({
          where: { id: target.id },
          data: {
            banned_at: bannedAt,
            banned_by: userId,
            banned_until: end,
            ...(active
              ? {
                  left_at: now,
                  role: conversation_member_role.member,
                  admin_rights: null,
                  promoted_by: null,
                }
              : {}),
            denied_perms: null,
            restricted_until: null,
          },
        }),
      () => ({
        conversation_id: conversation.id,
        actor_id: userId,
        action: 'member_banned',
        target_user_id: targetUserId,
        details: { until: end ? end.toISOString() : null, was_member: active },
      }),
    );
    if (active) {
      this.events.safeBroadcast(() =>
        this.events.leaveConversationRoom(conversation.hash, targetUserId),
      );
      this.broadcast(conversation, 'member:removed', {
        user_id: targetUserId,
        removed_by: userId,
        banned: true,
      });
    }
    return {
      user_id: targetUserId,
      banned_by: userId,
      banned_at: bannedAt,
      banned_until: end,
    };
  }

  /** F10 DELETE v1/conversations/:hash/bans/:user_id: lifts a ban (it does not add the user back). Needs ban_users. */
  async unban(
    userId: string,
    conversationHash: string,
    targetUserId: string,
    now: Date = new Date(),
  ): Promise<void> {
    const { conversation } = await this.group(userId, conversationHash);
    this.conversations.assertGroupRight(conversation, userId, 'ban_users');
    const target = conversation.members.find((m) => m.user_id === targetUserId);
    if (!target || !isBannedNow(target, now))
      throw new NotFoundException({
        statusCode: 404,
        code: 'NOT_BANNED',
        message:
          'That user is not banned!||អ្នកប្រើប្រាស់នេះមិនត្រូវបានហាមឃាត់ទេ!',
      });
    await runWithAdminLog(
      this.prisma,
      (db) =>
        db.conversation_members.update({
          where: { id: target.id },
          data: { banned_at: null, banned_by: null, banned_until: null },
        }),
      () => ({
        conversation_id: conversation.id,
        actor_id: userId,
        action: 'member_unbanned',
        target_user_id: targetUserId,
      }),
    );
    this.events.safeBroadcast(() =>
      this.events.notifyUsers(this.owners(conversation), 'member:unbanned', {
        conversation_hash: conversation.hash,
        user_id: targetUserId,
        unbanned_by: userId,
      }),
    );
  }

  /** F10 GET v1/conversations/:hash/bans: who is banned now (needs ban_users). */
  async listBans(
    userId: string,
    conversationHash: string,
    now: Date = new Date(),
  ): Promise<BanViewDto[]> {
    const { conversation } = await this.group(userId, conversationHash);
    this.conversations.assertGroupRight(conversation, userId, 'ban_users');
    return conversation.members
      .filter((m) => isBannedNow(m, now))
      .map((m) => ({
        user_id: m.user_id,
        banned_by: m.banned_by ?? null,
        banned_at: m.banned_at as Date,
        banned_until: m.banned_until ?? null,
      }));
  }

  /**
   * F10 PUT v1/conversations/:hash/members/:user_id/restriction: takes permissions (false keys) from a plain member
   * until a time (null = for good). No false key = the restriction is lifted. Needs ban_users. Only the member and
   * the owner/admins hear of it.
   */
  async restrict(
    userId: string,
    conversationHash: string,
    targetUserId: string,
    permissions: MemberPermsPatchDto,
    until: string | null | undefined,
    now: Date = new Date(),
  ): Promise<RestrictionViewDto> {
    const { conversation, me } = await this.group(userId, conversationHash);
    this.conversations.assertGroupRight(conversation, userId, 'ban_users');
    const target = conversation.members.find(
      (m) => m.user_id === targetUserId && !m.left_at,
    );
    if (!target)
      throw new NotFoundException(
        'That user is not a member of this group!||អ្នកប្រើប្រាស់នេះមិនមែនជាសមាជិកនៃក្រុមនេះទេ!',
      );
    if (target.role !== conversation_member_role.member || target === me)
      throw denied(
        'RESTRICT_TARGET_DENIED',
        'Only a plain member can be restricted!||មានតែសមាជិកធម្មតាទេដែលអាចត្រូវបានដាក់កំហិត!',
      );
    const takeAway = MEMBER_PERMS.filter(
      (p) => (permissions as Record<string, unknown>)[p] === false,
    );
    const mask = patchMask(
      MEMBER_PERMS,
      0,
      Object.fromEntries(takeAway.map((p) => [p, true])),
    );
    const end = mask ? parseUntil(until, now) : null;
    const before = deniedNow(target, now);
    await runWithAdminLog(
      this.prisma,
      (db) =>
        db.conversation_members.update({
          where: { id: target.id },
          data: mask
            ? { denied_perms: mask, restricted_until: end }
            : { denied_perms: null, restricted_until: null },
        }),
      () => ({
        conversation_id: conversation.id,
        actor_id: userId,
        action: 'member_restricted',
        target_user_id: targetUserId,
        details: {
          old: permsView(ALL_MEMBER_PERMS & ~before),
          new: permsView(ALL_MEMBER_PERMS & ~mask),
          until: end ? end.toISOString() : null,
        },
      }),
    );
    const view = {
      user_id: targetUserId,
      permissions: permsView(ALL_MEMBER_PERMS & ~mask),
      until: end,
    };
    this.events.safeBroadcast(() =>
      this.events.notifyUsers(
        [...new Set([targetUserId, ...this.owners(conversation)])],
        'member:restricted',
        { conversation_hash: conversation.hash, ...view },
      ),
    );
    return view;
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
