import {
  index,
  int,
  mysqlTable,
  timestamp,
  unique,
} from 'drizzle-orm/mysql-core';
import { conversationFolders } from './conversation-folders';
import { conversations } from './conversations';

// A conversation in a folder. One row per folder + conversation; a
// conversation can be in any number of folders.
export const conversationFolderItems = mysqlTable(
  'conversation_folder_items',
  {
    id: int('id').autoincrement().primaryKey(),
    folder_id: int('folder_id')
      .notNull()
      .references(() => conversationFolders.id, { onDelete: 'cascade' }),
    conversation_id: int('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    pin_position: int('pin_position'),
    created_at: timestamp('created_at').defaultNow().notNull(),
    updated_at: timestamp('updated_at').defaultNow().onUpdateNow().notNull(),
  },
  (table) => [
    unique('conversation_folder_items_folder_id_conversation_id_key').on(
      table.folder_id,
      table.conversation_id,
    ),
    index('conversation_folder_items_conversation_id_idx').on(
      table.conversation_id,
    ),
  ],
);
