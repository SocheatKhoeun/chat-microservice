import {
  AnyMySqlColumn,
  boolean,
  index,
  int,
  mysqlEnum,
  mysqlTable,
  text,
  timestamp,
  varchar,
} from 'drizzle-orm/mysql-core';
import { conversations } from './conversations';
import { conversationTopics } from './conversation-topics';
import { users } from './users';

export const messages = mysqlTable(
  'messages',
  {
    id: int('id').autoincrement().primaryKey(),
    hash: varchar('hash', { length: 255 }).unique(),
    conversation_id: int('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    sender_id: varchar('sender_id', { length: 255 })
      .notNull()
      .references(() => users.id),
    type: mysqlEnum('type', [
      'text',
      'image',
      'video',
      'audio',
      'file',
      'system',
    ]),
    message_conent: text('message_conent'),
    message_key: varchar('message_key', { length: 255 }),
    replied_message_id: int('replied_message_id').references(
      (): AnyMySqlColumn => messages.id,
      { onDelete: 'set null' },
    ),
    edited_at: timestamp('edited_at'),
    deleted_at: timestamp('deleted_at'),
    is_pinned: boolean('is_pinned').default(false).notNull(),
    pinned_at: timestamp('pinned_at'),
    pinned_by: varchar('pinned_by', { length: 255 }).references(() => users.id),
    original_sender_id: varchar('original_sender_id', {
      length: 255,
    }).references(() => users.id, { onDelete: 'set null' }),
    // Topic in a group; null = General (no topic)
    topic_id: int('topic_id').references(() => conversationTopics.id, {
      onDelete: 'set null',
    }),
    created_at: timestamp('created_at').defaultNow().notNull(),
    updated_at: timestamp('updated_at').defaultNow().onUpdateNow().notNull(),
  },
  (table) => [index('messages_topic_id_id_idx').on(table.topic_id, table.id)],
);
