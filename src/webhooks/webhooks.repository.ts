import { Injectable } from '@nestjs/common'
import { SupabaseService } from '../supabase/supabase.service'

@Injectable()
export class WebhooksRepository {
  constructor(private readonly supabaseService: SupabaseService) {}

  /**
   * `*` rather than named columns: `push_notifications` only exists once
   * scripts/2026-12-webhook-events.sql has run, and naming a missing
   * column would fail the whole lookup.
   */
  async findByWebhookId(webhookId: string) {
    return this.supabaseService
      .getClient()
      .from('connections_webhook')
      .select('*')
      .eq('webhook_id', webhookId)
      .maybeSingle()
  }

  /** Which connection a view reads from — the PostHog webhook URL names both. */
  async findViewConnectionId(viewId: string) {
    return this.supabaseService
      .getClient()
      .from('views')
      .select('connection_id')
      .eq('id', viewId)
      .maybeSingle()
  }

  async findValidKey(connectionId: string, keyHash: string) {
    return this.supabaseService
      .getClient()
      .from('connections_webhook_keys')
      .select('id')
      .eq('connection_id', connectionId)
      .eq('key_hash', keyHash)
      .is('revoked_at', null)
      .maybeSingle()
  }

  /** Who owns the webhook, and which project it belongs to (null = Common). */
  async findConnection(connectionId: string) {
    return this.supabaseService
      .getClient()
      .from('connections')
      .select('user_id, name, project_id')
      .eq('id', connectionId)
      .maybeSingle()
  }

  async findProjectName(projectId: string) {
    return this.supabaseService
      .getClient()
      .from('projects')
      .select('name')
      .eq('id', projectId)
      .maybeSingle()
  }

  /** Calls accepted since `sinceIso` — what the daily limit counts. */
  async countEventsSince(connectionId: string, sinceIso: string) {
    return this.supabaseService
      .getClient()
      .from('webhook_events')
      .select('id', { count: 'exact', head: true })
      .eq('connection_id', connectionId)
      .gte('created_at', sinceIso)
  }

  async insertEvent(row: {
    connection_id: string
    event: string
    title: string | null
    value: number | null
    currency: string | null
    properties: Record<string, unknown>
  }) {
    return this.supabaseService
      .getClient()
      .from('webhook_events')
      .insert(row)
      .select('id')
      .single()
  }
}
