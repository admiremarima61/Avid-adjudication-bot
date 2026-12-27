import { boolean, integer, jsonb, pgTable, primaryKey, text, timestamp } from 'drizzle-orm/pg-core';

export const tournament = pgTable('tournament', {
  id: integer('id').primaryKey(),
  adminHash: text('admin_hash'),
  revision: integer('revision').default(0).notNull(),
  initialized: boolean('initialized').default(false).notNull(),
  closed: boolean('closed').default(false).notNull(),
});

export const records = pgTable('tournament_records', {
  collection: text('collection').notNull(),
  key: text('key').notNull(),
  value: jsonb('value'),
}, (table) => [primaryKey({ columns: [table.collection, table.key] })]);

export const sessions = pgTable('tournament_sessions', {
  tokenHash: text('token_hash').primaryKey(),
  member: text('member').notNull(),
  credential: text('credential').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
});

export const attempts = pgTable('tournament_login_attempts', {
  bucket: text('bucket').primaryKey(),
  count: integer('count').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
});
