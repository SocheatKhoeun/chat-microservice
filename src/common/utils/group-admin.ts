/**
 * P4e (messages-telegram): group admin rights, member permissions, the admin log, ban/restrict and slow mode.
 *
 * CHAT_GROUP_ADMIN=on turns all of it on; anything else = off: the new routes answer 404, no admin log row is
 * written, and every group check is the one from before (owner or admin).
 */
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
