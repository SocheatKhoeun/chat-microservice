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
  // sec-chat-token (b): ON -> /v1/auth/login and v1/server/* only from server_ip_allowlist (empty = refused)
  login_server_only: boolean('login_server_only').default(false).notNull(),
  // sec-chat-token (b): optional source IPs / CIDRs (comma or space separated) for login + server routes
  server_ip_allowlist: varchar('server_ip_allowlist', { length: 1024 }),
  created_at: timestamp('created_at').defaultNow().notNull(),
  updated_at: timestamp('updated_at').defaultNow().onUpdateNow().notNull(),
});
