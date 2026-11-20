import {
  boolean,
  int,
  mysqlTable,
  timestamp,
  varchar,
} from 'drizzle-orm/mysql-core';
import { oauthClientGrantTypes } from './oauth-client-grant-types';

export const oauthClients = mysqlTable('oauth_clients', {
  id: int('id').autoincrement().primaryKey(),
  client_id: varchar('client_id', { length: 191 }).notNull().unique(),
  client_secret: varchar('client_secret', { length: 191 }).notNull(),
  grant_type_id: int('grant_type_id')
    .notNull()
    .references(() => oauthClientGrantTypes.id),
  is_disabled: boolean('is_disabled').default(false).notNull(),
  // sec-oms-11d: ON -> this client's users start a first chat only via the trusted server routes
  first_contact_server_only: boolean('first_contact_server_only')
    .default(false)
    .notNull(),
  created_at: timestamp('created_at').defaultNow().notNull(),
  updated_at: timestamp('updated_at').defaultNow().onUpdateNow().notNull(),
});
