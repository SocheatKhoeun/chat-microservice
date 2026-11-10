import {
  boolean,
  index,
  int,
  mysqlTable,
  timestamp,
  tinyint,
  varchar,
} from 'drizzle-orm/mysql-core';
import { conversations } from './conversations';
import { users } from './users';

// A topic (sub-thread) in a group conversation (docs/GROUP_TOPICS.md).
// Soft-deleted with status = 0; its messages are hidden with it.
export const conversationTopics = mysqlTable(
  'conversation_topics',
  {
    id: int('id').autoincrement().primaryKey(),
    hash: varchar('hash', { length: 255 }).notNull().unique(),
    conversation_id: int('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 128 }).notNull(),
    emoji: varchar('emoji', { length: 16 }),
    is_closed: boolean('is_closed').default(false).notNull(),
    created_by: varchar('created_by', { length: 255 })
      .notNull()
      .references(() => users.id),
    status: tinyint('status').default(1).notNull(),
    created_at: timestamp('created_at').defaultNow().notNull(),
    updated_at: timestamp('updated_at').defaultNow().onUpdateNow().notNull(),
  },
  (table) => [
    index('conversation_topics_conversation_id_status_idx').on(
      table.conversation_id,
      table.status,
    ),
  ],
);
