import { Injectable } from '@nestjs/common'
import { SupabaseService } from '../supabase/supabase.service'

const COLUMNS =
  'id, project_id, happened_on, title, note, analysis, analyzed_at, created_at, updated_at'

/** `project_decisions` — every query filters by `user_id` (service-role client). */
@Injectable()
export class DecisionsRepository {
  constructor(private readonly supabaseService: SupabaseService) {}

  private table() {
    return this.supabaseService.getClient().from('project_decisions')
  }

  listByProject(userId: string, projectId: string) {
    return this.table()
      .select(COLUMNS)
      .eq('user_id', userId)
      .eq('project_id', projectId)
      .order('happened_on', { ascending: true })
      .order('created_at', { ascending: true })
  }

  /** Every decision the user has, newest first — for the AI chat. */
  listByUser(userId: string, limit: number) {
    return this.table()
      .select(COLUMNS)
      .eq('user_id', userId)
      .order('happened_on', { ascending: false })
      .limit(limit)
  }

  countByUser(userId: string) {
    return this.table().select('id', { count: 'exact', head: true }).eq('user_id', userId)
  }

  findById(userId: string, id: string) {
    return this.table().select(COLUMNS).eq('user_id', userId).eq('id', id).maybeSingle()
  }

  insert(row: Record<string, unknown>) {
    return this.table().insert(row).select(COLUMNS).single()
  }

  update(userId: string, id: string, patch: Record<string, unknown>) {
    return this.table()
      .update(patch)
      .eq('user_id', userId)
      .eq('id', id)
      .select(COLUMNS)
      .maybeSingle()
  }

  delete(userId: string, id: string) {
    return this.table().delete().eq('user_id', userId).eq('id', id).select('id').maybeSingle()
  }
}
