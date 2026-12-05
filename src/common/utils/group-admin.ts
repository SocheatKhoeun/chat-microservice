/**
 * P4e (messages-telegram): group admin rights, member permissions, the admin log, ban/restrict and slow mode.
 *
 * CHAT_GROUP_ADMIN=on turns all of it on; anything else = off: the new routes answer 404, no admin log row is
 * written, and every group check is the one from before (owner or admin).
 */
import { ForbiddenException } from '@nestjs/common';
import { Prisma } from '../../../generated/prisma/client';

export const groupAdminEnabled = (
  env: NodeJS.ProcessEnv = process.env,
): boolean => env.CHAT_GROUP_ADMIN?.trim().toLowerCase() === 'on';

export type AdminLogAction =
  | 'info_changed'
  | 'member_added'
  | 'member_removed'
  | 'role_changed'
  | 'admin_rights_changed'
  | 'permissions_changed'
  | 'member_banned'
  | 'member_unbanned'
  | 'member_restricted'
  | 'slow_mode_changed'
  | 'message_deleted'
  | 'message_pinned'
  | 'message_unpinned'
  | 'topic_created'
  | 'topic_updated'
  | 'topic_deleted';

export const ADMIN_LOG_ACTIONS: readonly AdminLogAction[] = [
  'info_changed',
  'member_added',
  'member_removed',
  'role_changed',
  'admin_rights_changed',
  'permissions_changed',
  'member_banned',
  'member_unbanned',
  'member_restricted',
  'slow_mode_changed',
  'message_deleted',
  'message_pinned',
  'message_unpinned',
  'topic_created',
  'topic_updated',
  'topic_deleted',
];

/** One admin log row. details: ids and old/new values only, never message text. */
export type AdminLogEntry = {
  conversation_id: number;
  actor_id: string;
  action: AdminLogAction;
  target_user_id?: string | null;
  details?: Prisma.InputJsonValue | null;
};

type LogWriter = {
  conversation_admin_log: {
    createMany(args: {
      data: Prisma.conversation_admin_logCreateManyInput[];
    }): Promise<unknown>;
  };
};

type TxRunner = {
  $transaction<R>(fn: (tx: Prisma.TransactionClient) => Promise<R>): Promise<R>;
};

/** Writes the rows with this client (a transaction's, so they commit or roll back with the action). */
export async function writeAdminLog(
  db: LogWriter,
  entries: AdminLogEntry | AdminLogEntry[] | null | undefined,
): Promise<void> {
  const rows = (Array.isArray(entries) ? entries : entries ? [entries] : [])
    .filter(Boolean)
    .map((e) => ({
      conversation_id: e.conversation_id,
      actor_id: e.actor_id,
      action: e.action,
      target_user_id: e.target_user_id ?? null,
      details: e.details ?? Prisma.DbNull,
    }));
  if (rows.length) await db.conversation_admin_log.createMany({ data: rows });
}

/**
 * Runs an action and its admin log rows in one transaction. Flag off: the action alone, on the plain client, as
 * before (no transaction, no row).
 */
export async function runWithAdminLog<T>(
  prisma: Prisma.TransactionClient & TxRunner,
  run: (db: Prisma.TransactionClient) => Promise<T>,
  log: (result: T) => AdminLogEntry | AdminLogEntry[] | null,
  env: NodeJS.ProcessEnv = process.env,
): Promise<T> {
  if (!groupAdminEnabled(env)) return run(prisma);
  return prisma.$transaction(async (tx) => {
    const result = await run(tx);
    await writeAdminLog(tx, log(result));
    return result;
  });
}

/* ---------- F3: admin rights and member permissions (bit masks in the DB, keyed booleans on the wire) ---------- */

export const ADMIN_RIGHTS = [
  'change_info',
  'delete_messages',
  'ban_users',
  'invite_users',
  'pin_messages',
  'manage_topics',
  'add_admins',
] as const;
export type AdminRight = (typeof ADMIN_RIGHTS)[number];

export const MEMBER_PERMS = [
  'send_messages',
  'send_media',
  'send_stickers',
  'send_polls',
  'embed_links',
  'pin_messages',
  'invite_users',
  'change_info',
] as const;
export type MemberPerm = (typeof MEMBER_PERMS)[number];

const maskOf = (list: readonly string[], keys: readonly string[]): number =>
  keys.reduce((m, k) => m | (1 << list.indexOf(k)), 0);

export const rightBit = (r: AdminRight): number => maskOf(ADMIN_RIGHTS, [r]);
export const permBit = (p: MemberPerm): number => maskOf(MEMBER_PERMS, [p]);

export const ALL_ADMIN_RIGHTS = (1 << ADMIN_RIGHTS.length) - 1;
/** An admin with no rights set (every admin before P4e): all but add_admins, as before (only the owner set roles). */
export const DEFAULT_ADMIN_RIGHTS = ALL_ADMIN_RIGHTS & ~rightBit('add_admins');
export const ALL_MEMBER_PERMS = (1 << MEMBER_PERMS.length) - 1;
/** A group with no permissions set: members send everything and pin, as before; they neither invite nor edit info. */
export const DEFAULT_MEMBER_PERMS = maskOf(MEMBER_PERMS, [
  'send_messages',
  'send_media',
  'send_stickers',
  'send_polls',
  'embed_links',
  'pin_messages',
]);

/** A mask as the wire shape: every key, true or false. */
export function rightsView(mask: number): Record<AdminRight, boolean> {
  return Object.fromEntries(
    ADMIN_RIGHTS.map((r) => [r, (mask & rightBit(r)) !== 0]),
  ) as Record<AdminRight, boolean>;
}

export function permsView(mask: number): Record<MemberPerm, boolean> {
  return Object.fromEntries(
    MEMBER_PERMS.map((p) => [p, (mask & permBit(p)) !== 0]),
  ) as Record<MemberPerm, boolean>;
}

/** Applies a partial {key: bool} patch to a mask; unknown keys are ignored (the DTO already refused them). */
export function patchMask(
  list: readonly string[],
  base: number,
  patch: Record<string, boolean | undefined>,
): number {
  let m = base;
  for (const [k, v] of Object.entries(patch)) {
    const i = list.indexOf(k);
    if (i < 0 || v === undefined) continue;
    m = v ? m | (1 << i) : m & ~(1 << i);
  }
  return m;
}

export type RightsMember = {
  role: string | null;
  left_at?: Date | null;
  admin_rights?: number | null;
  /** F10: permissions taken from this member until restricted_until (null = for good) */
  denied_perms?: number | null;
  restricted_until?: Date | null;
};

export type PermsConversation = { member_perms?: number | null };

/** The member's admin rights: the owner all, an admin their own (or the default), anyone else none. */
export function rightsOf(m: RightsMember | undefined | null): number {
  if (!m || m.left_at) return 0;
  if (m.role === 'owner') return ALL_ADMIN_RIGHTS;
  if (m.role === 'admin')
    return (m.admin_rights ?? DEFAULT_ADMIN_RIGHTS) & ALL_ADMIN_RIGHTS;
  return 0;
}

/** F10: the permissions a restriction takes away now (none once it ran out). */
export function deniedNow(
  m: RightsMember | undefined | null,
  now: Date = new Date(),
): number {
  if (!m?.denied_perms) return 0;
  if (m.restricted_until && m.restricted_until.getTime() <= now.getTime())
    return 0;
  return m.denied_perms & ALL_MEMBER_PERMS;
}

/** The member's permissions now: owner and admins all; a member the group's, less a running restriction. */
export function permsOf(
  conversation: PermsConversation,
  m: RightsMember | undefined | null,
  now: Date = new Date(),
): number {
  if (!m || m.left_at) return 0;
  if (m.role === 'owner' || m.role === 'admin') return ALL_MEMBER_PERMS;
  const group =
    (conversation.member_perms ?? DEFAULT_MEMBER_PERMS) & ALL_MEMBER_PERMS;
  return group & ~deniedNow(m, now);
}

type GroupLike = PermsConversation & {
  type: string | null;
  members: (RightsMember & { user_id: string })[];
};

const activeMember = (c: GroupLike, userId: string) =>
  c.members.find((m) => m.user_id === userId && !m.left_at);

/**
 * F3 (flag on): an admin right, or (for change_info, invite_users, pin_messages) the members' permission; else
 * 403 GROUP_RIGHT_DENIED naming the right.
 */
export function assertRightIn(
  conversation: GroupLike,
  userId: string,
  right: AdminRight,
  memberPerm?: MemberPerm,
): void {
  const member = activeMember(conversation, userId);
  if ((rightsOf(member) & rightBit(right)) !== 0) return;
  if (
    memberPerm &&
    member?.role === 'member' &&
    (permsOf(conversation, member) & permBit(memberPerm)) !== 0
  )
    return;
  throw new ForbiddenException({
    statusCode: 403,
    code: 'GROUP_RIGHT_DENIED',
    right,
    message:
      "You don't have the right to do this in this group!||អ្នកមិនមានសិទ្ធិធ្វើវាក្នុងក្រុមនេះទេ!",
  });
}

/**
 * F3: a send into a group needs send_messages and, for its kind, send_media / send_stickers / send_polls. Owner and
 * admins are never limited; direct chats and flag off: nothing is checked.
 */
export function assertCanSendIn(
  conversation: GroupLike,
  userId: string,
  needs: MemberPerm[],
): void {
  if (!groupAdminEnabled() || conversation.type !== 'group') return;
  const have = permsOf(conversation, activeMember(conversation, userId));
  const missing = (['send_messages', ...needs] as MemberPerm[]).find(
    (p) => (have & permBit(p)) === 0,
  );
  if (missing)
    throw new ForbiddenException({
      statusCode: 403,
      code: 'PERMISSION_DENIED',
      permission: missing,
      message:
        "You can't send this in this group!||អ្នកមិនអាចផ្ញើវាក្នុងក្រុមនេះបានទេ!",
    });
}

/** F3: links get a preview only while the sender may embed links (flag off, direct chats, admins: always). */
export function mayEmbedLinksIn(
  conversation: GroupLike,
  userId: string,
): boolean {
  if (!groupAdminEnabled() || conversation.type !== 'group') return true;
  return (
    (permsOf(conversation, activeMember(conversation, userId)) &
      permBit('embed_links')) !==
    0
  );
}

/* ---------- F10: ban and restrict ---------- */

/** A ban or restriction lasts at least 30 s and at most 366 days; null = for good. */
export const BAN_MIN_MS = 30_000;
export const BAN_MAX_MS = 366 * 86_400_000;

export type BanFields = {
  banned_at?: Date | null;
  banned_until?: Date | null;
};

export const isBannedNow = (
  m: BanFields | undefined | null,
  now: Date = new Date(),
): boolean =>
  !!m?.banned_at &&
  (!m.banned_until || m.banned_until.getTime() > now.getTime());

/* ---------- F5 / D10: slow mode ---------- */

/** The waits a group may set (seconds); 0 = off. */
export const SLOW_MODE_STEPS = [0, 10, 30, 60, 300, 900, 3600] as const;

type SlowGroup = GroupLike & { slow_mode_s?: number | null };

/** The wait this user has in this group: plain members of a group with slow mode on (flag on); else 0. */
export function slowModeFor(conversation: SlowGroup, userId: string): number {
  if (!groupAdminEnabled() || conversation.type !== 'group') return 0;
  const slow = conversation.slow_mode_s ?? 0;
  if (slow <= 0) return 0;
  return activeMember(conversation, userId)?.role === 'member' ? slow : 0;
}
