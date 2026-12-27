/**
 * Drizzle table definitions — only the tables Drizzle queries so far.
 *
 * The schema itself is still owned by the hand-applied SQL in
 * `scripts/` (and Supabase); these mirror the columns we read. Add a
 * table here when a new query moves to Drizzle.
 */
import { jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core'

export const people = pgTable('people', {
  id: uuid('id').primaryKey(),
  projectId: uuid('project_id').notNull(),
  userId: uuid('user_id').notNull(),
  displayName: text('display_name'),
  primaryEmail: text('primary_email'),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true, mode: 'string' }),
  country: text('country'),
  initialSource: text('initial_source'),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull(),
})

export const peopleIdentifiers = pgTable('people_identifiers', {
  id: uuid('id').primaryKey(),
  personId: uuid('person_id').notNull(),
  projectId: uuid('project_id').notNull(),
  userId: uuid('user_id').notNull(),
  connectionId: uuid('connection_id'),
  source: text('source').notNull(),
  externalId: text('external_id').notNull(),
})

export const eventDefinitions = pgTable('event_definitions', {
  id: uuid('id').primaryKey(),
  projectId: uuid('project_id').notNull(),
  userId: uuid('user_id').notNull(),
  connectionId: uuid('connection_id').notNull(),
  source: text('source').notNull(),
  eventKey: text('event_key').notNull(),
  displayName: text('display_name'),
})

export const peopleEvents = pgTable('people_events', {
  id: uuid('id').primaryKey(),
  projectId: uuid('project_id').notNull(),
  userId: uuid('user_id').notNull(),
  personId: uuid('person_id').notNull(),
  eventDefinitionId: uuid('event_definition_id').notNull(),
  connectionId: uuid('connection_id'),
  sourceEventId: text('source_event_id').notNull(),
  occurredAt: timestamp('occurred_at', { withTimezone: true, mode: 'string' }).notNull(),
  properties: jsonb('properties').$type<Record<string, unknown>>().notNull(),
})
