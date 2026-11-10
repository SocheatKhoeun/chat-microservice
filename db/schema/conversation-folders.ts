import {
  index,
  int,
  mysqlTable,
  timestamp,
  tinyint,
  varchar,
} from 'drizzle-orm/mysql-core';
import { users } from './users';

// A user's custom conversation folder (docs/CONVERSATION_FOLDERS.md): a
// hand-picked list of the user's conversations, direct or group. The built-in
// "All chats" folder is virtual and never stored.
export const conversationFolders = mysqlTable(
  'conversation_folders',
  {
    id: int('id').autoincrement().primaryKey(),
    hash: varchar('hash', { length: 255 }).notNull().unique(),
    user_id: varchar('user_id', { length: 255 })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 64 }).notNull(),
    emoji: varchar('emoji', { length: 16 }),
    position: int('position').notNull(),
    status: tinyint('status').default(1).notNull(),
    created_at: timestamp('created_at').defaultNow().notNull(),
    updated_at: timestamp('updated_at').defaultNow().onUpdateNow().notNull(),
  },
  (table) => [
    index('conversation_folders_user_id_status_position_idx').on(
      table.user_id,
      table.status,
      table.position,
    ),
  ],
);
