import { Injectable } from '@nestjs/common'
import { SupabaseService } from '../supabase/supabase.service'

@Injectable()
export class PeopleRepository {
  constructor(private readonly supabaseService: SupabaseService) {}

  // ── people ────────────────────────────────────────────────────

  listByProject(
    userId: string,
    projectId: string,
    opts: { limit: number; search?: string },
  ) {
    let query = this.supabaseService
      .getClient()
      .from('people')
      .select('*')
      .eq('user_id', userId)
      .eq('project_id', projectId)
      .order('updated_at', { ascending: false })
      .limit(opts.limit)

    if (opts.search) {
      // Quoted, so a comma or bracket in what was typed ("Smith, John")
      // stays part of the value instead of breaking the filter.
      const value = `"${opts.search.replace(/["\\]/g, '\\$&')}"`
      query = query.or(`primary_email.ilike.${value},display_name.ilike.${value}`)
    }

    return query
  }

  findById(userId: string, personId: string) {
    return this.supabaseService
      .getClient()
      .from('people')
      .select('*')
      .eq('user_id', userId)
      .eq('id', personId)
      .maybeSingle()
  }

  findIdById(userId: string, personId: string) {
    return this.supabaseService
      .getClient()
      .from('people')
      .select('id, project_id')
      .eq('user_id', userId)
      .eq('id', personId)
      .maybeSingle()
  }

  insert(row: Record<string, unknown>) {
    return this.supabaseService
      .getClient()
      .from('people')
      .insert(row)
      .select('id')
      .single()
  }

  findIdsForMerge(userId: string, personIds: string[]) {
    return this.supabaseService
      .getClient()
      .from('people')
      .select('id, created_at')
      .eq('user_id', userId)
      .in('id', personIds)
      .order('created_at', { ascending: true })
  }

  deleteByIds(userId: string, personIds: string[]) {
    return this.supabaseService
      .getClient()
      .from('people')
      .delete()
      .eq('user_id', userId)
      .in('id', personIds)
  }

  /** Drop every person in a project (identifiers/events cascade). */
  deleteByProject(userId: string, projectId: string) {
    return this.supabaseService
      .getClient()
      .from('people')
      .delete()
      .eq('user_id', userId)
      .eq('project_id', projectId)
  }

  countByProject(userId: string, projectId: string) {
    return this.supabaseService
      .getClient()
      .from('people')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', userId)
      .eq('project_id', projectId)
  }

  findEnrichmentFields(userId: string, personId: string) {
    return this.supabaseService
      .getClient()
      .from('people')
      .select('primary_email, display_name, country, initial_source, last_seen_at')
      .eq('user_id', userId)
      .eq('id', personId)
      .maybeSingle()
  }

  update(userId: string, personId: string, patch: Record<string, unknown>) {
    return this.supabaseService
      .getClient()
      .from('people')
      .update(patch)
      .eq('user_id', userId)
      .eq('id', personId)
  }

  // ── people_identifiers ────────────────────────────────────────

  findIdentifiersByPersonId(userId: string, personId: string) {
    return this.supabaseService
      .getClient()
      .from('people_identifiers')
      .select('*')
      .eq('user_id', userId)
      .eq('person_id', personId)
      .order('created_at', { ascending: true })
  }

  findMatchingPersonIds(userId: string, projectId: string, orClause: string) {
    return this.supabaseService
      .getClient()
      .from('people_identifiers')
      .select('person_id')
      .eq('user_id', userId)
      .eq('project_id', projectId)
      .or(orClause)
  }

  findIdentifiersByPersonIds(userId: string, personIds: string[]) {
    return this.supabaseService
      .getClient()
      .from('people_identifiers')
      .select('id, source, external_id')
      .eq('user_id', userId)
      .in('person_id', personIds)
  }

  updateIdentifierPersonId(id: string, personId: string) {
    return this.supabaseService
      .getClient()
      .from('people_identifiers')
      .update({ person_id: personId })
      .eq('id', id)
  }

  /**
   * Forget how far a person's stored PostHog activity goes, so the next
   * refresh reads their whole history again (best effort; the table only
   * exists once scripts/2026-12-people-activity.sql is applied).
   */
  resetActivityState(userId: string, personId: string) {
    return this.supabaseService
      .getClient()
      .from('people_activity_state')
      .delete()
      .eq('user_id', userId)
      .eq('person_id', personId)
  }

  deleteIdentifierById(id: string) {
    return this.supabaseService.getClient().from('people_identifiers').delete().eq('id', id)
  }

  upsertIdentifiers(rows: Record<string, unknown>[]) {
    return this.supabaseService
      .getClient()
      .from('people_identifiers')
      .upsert(rows, {
        onConflict: 'project_id,source,external_id',
        ignoreDuplicates: false,
      })
  }

  // ── people_events ─────────────────────────────────────────────

  findEventsByPersonId(userId: string, personId: string, limit: number) {
    return this.supabaseService
      .getClient()
      .from('people_events')
      .select(
        'id, occurred_at, properties, source_event_id, connection_id, event_definitions!inner(event_key, display_name, source)',
      )
      .eq('user_id', userId)
      .eq('person_id', personId)
      // PostHog events once copied here are read live now.
      .neq('event_definitions.source', 'posthog')
      .order('occurred_at', { ascending: false })
      .limit(limit)
  }

  upsertEvents(rows: Record<string, unknown>[]) {
    return this.supabaseService
      .getClient()
      .from('people_events')
      .upsert(rows, {
        onConflict: 'connection_id,source_event_id',
        ignoreDuplicates: false,
      })
  }

  updateEventPersonIdForLosers(userId: string, survivorId: string, loserIds: string[]) {
    return this.supabaseService
      .getClient()
      .from('people_events')
      .update({ person_id: survivorId })
      .eq('user_id', userId)
      .in('person_id', loserIds)
  }

  // ── event_definitions ─────────────────────────────────────────

  upsertEventDefinition(row: Record<string, unknown>) {
    return this.supabaseService
      .getClient()
      .from('event_definitions')
      .upsert(row, { onConflict: 'connection_id,event_key', ignoreDuplicates: false })
      .select('id')
      .single()
  }

  // ── connection_sync_state ─────────────────────────────────────

  findLastSyncedAt(connectionId: string, userId: string) {
    return this.supabaseService
      .getClient()
      .from('connection_sync_state')
      .select('last_synced_at')
      .eq('connection_id', connectionId)
      .eq('user_id', userId)
      .maybeSingle()
  }

  findSyncCursor(connectionId: string, userId: string) {
    return this.supabaseService
      .getClient()
      .from('connection_sync_state')
      .select('cursor')
      .eq('connection_id', connectionId)
      .eq('user_id', userId)
      .maybeSingle()
  }

  findSyncStateByProject(userId: string, projectId: string) {
    return this.supabaseService
      .getClient()
      .from('connection_sync_state')
      .select('connection_id, last_synced_at, last_status')
      .eq('user_id', userId)
      .eq('project_id', projectId)
  }

  upsertSyncState(row: Record<string, unknown>) {
    return this.supabaseService
      .getClient()
      .from('connection_sync_state')
      .upsert(row, { onConflict: 'connection_id' })
  }
}
