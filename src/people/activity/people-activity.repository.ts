import { Injectable } from '@nestjs/common'
import { SupabaseService } from '../../supabase/supabase.service'

export interface PeopleActivityDbRow {
  user_id: string
  project_id: string
  person_id: string
  connection_id: string
  activity_key: string
  kind: 'visit' | 'event'
  occurred_at: string
  ended_at: string | null
  event_key: string
  label: string
  properties: Record<string, unknown>
}

export interface PeopleActivityStateRow {
  person_id: string
  connection_id: string
  user_id: string
  history_from: string
  synced_until: string
}

/** Supabase reads/writes for stored activity (`scripts/2026-12-people-activity.sql`). */
@Injectable()
export class PeopleActivityRepository {
  constructor(private readonly supabaseService: SupabaseService) {}

  private get db() {
    return this.supabaseService.getClient()
  }

  /** People of a project seen since `since`, with their identifiers (one page). */
  findRecentPeople(userId: string, projectId: string, since: string, from: number, to: number) {
    return this.db
      .from('people')
      .select('id, primary_email, people_identifiers(source, external_id, connection_id)')
      .eq('user_id', userId)
      .eq('project_id', projectId)
      .gte('last_seen_at', since)
      .order('id')
      .range(from, to)
  }

  findStates(connectionId: string, personIds: string[]) {
    return this.db
      .from('people_activity_state')
      .select('person_id, connection_id, user_id, history_from, synced_until')
      .eq('connection_id', connectionId)
      .in('person_id', personIds)
  }

  /** Every stored connection of one person. */
  findStatesForPerson(userId: string, personId: string) {
    return this.db
      .from('people_activity_state')
      .select('connection_id, history_from, synced_until')
      .eq('user_id', userId)
      .eq('person_id', personId)
  }

  upsertStates(rows: PeopleActivityStateRow[]) {
    return this.db.from('people_activity_state').upsert(rows, { onConflict: 'person_id,connection_id' })
  }

  findByKeys(connectionId: string, keys: string[]) {
    return this.db
      .from('people_activity')
      .select('activity_key, person_id, occurred_at, ended_at, properties')
      .eq('connection_id', connectionId)
      .in('activity_key', keys)
  }

  upsertActivity(rows: PeopleActivityDbRow[]) {
    return this.db.from('people_activity').upsert(rows, { onConflict: 'connection_id,activity_key' })
  }

  findForPerson(userId: string, personId: string, connectionIds: string[], limit: number) {
    return this.db
      .from('people_activity')
      .select('activity_key, connection_id, kind, occurred_at, ended_at, event_key, label, properties')
      .eq('user_id', userId)
      .eq('person_id', personId)
      .in('connection_id', connectionIds)
      .order('occurred_at', { ascending: false })
      .limit(limit)
  }

  /** Stored people who haven't been seen since `before` (one page). */
  findQuietStates(before: string, limit: number) {
    return this.db
      .from('people_activity_state')
      .select('person_id, connection_id, people!inner(last_seen_at)')
      .lt('people.last_seen_at', before)
      .limit(limit)
  }

  deleteForPeople(personIds: string[]) {
    return this.db.from('people_activity').delete().in('person_id', personIds)
  }

  deleteStatesForPeople(personIds: string[]) {
    return this.db.from('people_activity_state').delete().in('person_id', personIds)
  }

  deleteOlderThan(before: string) {
    return this.db.from('people_activity').delete().lt('occurred_at', before)
  }

  raiseHistoryFrom(to: string) {
    return this.db.from('people_activity_state').update({ history_from: to }).lt('history_from', to)
  }
}
