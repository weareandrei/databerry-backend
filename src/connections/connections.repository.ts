import { Injectable } from '@nestjs/common'
import { SupabaseService } from '../supabase/supabase.service'

export type StripeCredentialTable = 'connections_stripe' | 'connections_stripe_manual'

/**
 * Credential table behind a Stripe connection type: OAuth (`stripe`) →
 * `connections_stripe`, API key (`stripe_manual`) → `connections_stripe_manual`.
 * Null for any non-Stripe type.
 */
export function stripeCredentialTableForType(type: string): StripeCredentialTable | null {
  if (type === 'stripe_manual') return 'connections_stripe_manual'
  if (type === 'stripe') return 'connections_stripe'
  return null
}

// Never add a credential column here: rows go to the client (see `toCamel`).
const CONNECTION_SELECT_WITH_JOINS =
  '*, connections_webhook(webhook_id), connections_google_analytics(property_id, property_name), connections_vercel(project_name), connections_mcp(server_url, auth_type), connections_posthog(project_id, host), connections_stripe(stripe_account_id), connections_stripe_manual(stripe_account_id), connections_sentry(org_slug)'

@Injectable()
export class ConnectionsRepository {
  constructor(private readonly supabaseService: SupabaseService) {}

  findByUserIdWithJoins(userId: string) {
    return this.supabaseService
      .getClient()
      .from('connections')
      .select(CONNECTION_SELECT_WITH_JOINS)
      .eq('user_id', userId)
      .order('created_at', { ascending: true })
  }

  findByIdWithJoins(connectionId: string, userId: string) {
    return this.supabaseService
      .getClient()
      .from('connections')
      .select(CONNECTION_SELECT_WITH_JOINS)
      .eq('id', connectionId)
      .eq('user_id', userId)
      .single()
  }

  insert(row: {
    name: string
    type: string
    user_id: string
    project_id?: string | null
  }) {
    return this.supabaseService
      .getClient()
      .from('connections')
      .insert({
        name: row.name,
        type: row.type,
        user_id: row.user_id,
        project_id: row.project_id ?? null,
      })
      .select()
      .single()
  }

  updateName(connectionId: string, userId: string, name: string) {
    return this.supabaseService
      .getClient()
      .from('connections')
      .update({ name })
      .eq('id', connectionId)
      .eq('user_id', userId)
      .select()
      .single()
  }

  updateProjectId(connectionId: string, userId: string, projectId: string | null) {
    return this.supabaseService
      .getClient()
      .from('connections')
      .update({ project_id: projectId })
      .eq('id', connectionId)
      .eq('user_id', userId)
      .select()
      .single()
  }

  delete(connectionId: string, userId: string) {
    return this.supabaseService
      .getClient()
      .from('connections')
      .delete()
      .eq('id', connectionId)
      .eq('user_id', userId)
  }

  deleteById(connectionId: string) {
    return this.supabaseService
      .getClient()
      .from('connections')
      .delete()
      .eq('id', connectionId)
  }

  /** Delete a connection's row in one of the per-type credential tables. */
  deleteTypeRow(table: string, connectionId: string) {
    return this.supabaseService.getClient().from(table).delete().eq('connection_id', connectionId)
  }

  findIdByConnectionAndUser(connectionId: string, userId: string) {
    return this.supabaseService
      .getClient()
      .from('connections')
      .select('id')
      .eq('id', connectionId)
      .eq('user_id', userId)
      .maybeSingle()
  }

  findTypesByUserId(userId: string, types: string[]) {
    return this.supabaseService
      .getClient()
      .from('connections')
      .select('type')
      .eq('user_id', userId)
      .in('type', types)
  }

  findTypeById(connectionId: string, userId: string) {
    return this.supabaseService
      .getClient()
      .from('connections')
      .select('type')
      .eq('id', connectionId)
      .eq('user_id', userId)
      .maybeSingle()
  }

  findTypeAndProjectId(connectionId: string, userId: string) {
    return this.supabaseService
      .getClient()
      .from('connections')
      .select('type, project_id')
      .eq('id', connectionId)
      .eq('user_id', userId)
      .maybeSingle()
  }

  findIdAndTypeByIdAndUserId(connectionId: string, userId: string) {
    return this.supabaseService
      .getClient()
      .from('connections')
      .select('id, type')
      .eq('id', connectionId)
      .eq('user_id', userId)
      .maybeSingle()
  }

  findTypeByConnectionId(connectionId: string) {
    return this.supabaseService
      .getClient()
      .from('connections')
      .select('type')
      .eq('id', connectionId)
      .maybeSingle()
  }

  findAnyOwnedId(userId: string, connectionIds: string[]) {
    return this.supabaseService
      .getClient()
      .from('connections')
      .select('id')
      .eq('user_id', userId)
      .in('id', connectionIds)
      .limit(1)
  }

  findAllByUserId(userId: string) {
    return this.supabaseService
      .getClient()
      .from('connections')
      .select('id, type, project_id')
      .eq('user_id', userId)
  }

  findMcpByUserId(userId: string) {
    return this.supabaseService
      .getClient()
      .from('connections')
      .select('id, name, project_id, type')
      .eq('user_id', userId)
      .eq('type', 'mcp')
  }

  findMcpConfig(connectionId: string, userId: string) {
    return this.supabaseService
      .getClient()
      .from('connections')
      .select(
        'id, user_id, connections_mcp(server_url, auth_type, auth_credential, auth_header_name, extra_headers)',
      )
      .eq('id', connectionId)
      .eq('user_id', userId)
      .single()
  }

  /** Every Stripe connection for the user (project-scoped + Common). */
  findStripeConnectionsForUser(userId: string) {
    return this.supabaseService
      .getClient()
      .from('connections')
      .select('id, type, project_id')
      .eq('user_id', userId)
      .in('type', ['stripe_manual', 'stripe'])
  }

  insertPosthog(row: {
    connection_id: string
    api_key: string
    project_id: unknown
    host: string
  }) {
    return this.supabaseService.getClient().from('connections_posthog').insert(row)
  }

  insertWebhook(connectionId: string) {
    return this.supabaseService
      .getClient()
      .from('connections_webhook')
      .insert({ connection_id: connectionId })
  }

  insertStripeManual(row: {
    connection_id: string
    api_key: string
    stripe_account_id: string
  }) {
    return this.supabaseService.getClient().from('connections_stripe_manual').insert(row)
  }

  insertPolar(row: {
    connection_id: string
    access_token: string
    organization_id: string
    organization_name: string
  }) {
    return this.supabaseService.getClient().from('connections_polar').insert(row)
  }

  insertVercel(row: {
    connection_id: string
    api_token: string
    project_id: unknown
    project_name: unknown
  }) {
    return this.supabaseService.getClient().from('connections_vercel').insert(row)
  }

  insertMcp(row: {
    connection_id: string
    server_url: string
    auth_type: string
    auth_credential: string | null
    auth_header_name: string | null
    extra_headers: string | null
  }) {
    return this.supabaseService.getClient().from('connections_mcp').insert(row)
  }

  insertWebhookKey(row: {
    connection_id: string
    name: string
    key_hash: string
    key_prefix: string
  }) {
    return this.supabaseService
      .getClient()
      .from('connections_webhook_keys')
      .insert(row)
      .select()
      .single()
  }

  findWebhookKeysByConnectionId(connectionId: string) {
    return this.supabaseService
      .getClient()
      .from('connections_webhook_keys')
      .select('id, name, key_prefix, revoked_at, created_at')
      .eq('connection_id', connectionId)
      .order('created_at', { ascending: true })
  }

  revokeWebhookKey(connectionId: string, keyId: string, revokedAt: string) {
    return this.supabaseService
      .getClient()
      .from('connections_webhook_keys')
      .update({ revoked_at: revokedAt })
      .eq('id', keyId)
      .eq('connection_id', connectionId)
  }

  /** `*`: `push_notifications` only exists once scripts/2026-12-webhook-events.sql ran. */
  findWebhookSettings(connectionId: string) {
    return this.supabaseService
      .getClient()
      .from('connections_webhook')
      .select('*')
      .eq('connection_id', connectionId)
      .maybeSingle()
  }

  updateWebhookPushNotifications(connectionId: string, pushNotifications: boolean) {
    return this.supabaseService
      .getClient()
      .from('connections_webhook')
      .update({ push_notifications: pushNotifications })
      .eq('connection_id', connectionId)
  }

  findWebhookEvents(connectionId: string, limit: number) {
    return this.supabaseService
      .getClient()
      .from('webhook_events')
      .select('id, event, title, value, currency, properties, created_at')
      .eq('connection_id', connectionId)
      .order('created_at', { ascending: false })
      .limit(limit)
  }

  countWebhookEventsSince(connectionId: string, sinceIso: string) {
    return this.supabaseService
      .getClient()
      .from('webhook_events')
      .select('id', { count: 'exact', head: true })
      .eq('connection_id', connectionId)
      .gte('created_at', sinceIso)
  }

  /** How many connections of these types the user has — for the plan's per-type cap. */
  countByTypes(userId: string, types: string[]) {
    return this.supabaseService
      .getClient()
      .from('connections')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', userId)
      .in('type', types)
  }

  /** How many projects the user has — for the plan's project cap. */
  countProjects(userId: string) {
    return this.supabaseService
      .getClient()
      .from('projects')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', userId)
  }

  /** How many views the user has in a project — for the plan's per-project cap. */
  countViewsInProject(userId: string, projectId: string) {
    return this.supabaseService
      .getClient()
      .from('views')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', userId)
      .eq('project_id', projectId)
  }

  findAccountPlan(userId: string) {
    return this.supabaseService
      .getClient()
      .from('accounts')
      .select('plan_id, trial_ends_at')
      .eq('user_id', userId)
      .maybeSingle()
  }

  findPlanLimits(planId: string) {
    return this.supabaseService
      .getClient()
      .from('subscriptions')
      .select('name, max_projects, max_views_per_project, max_connections_per_type, allowed_connection_types, is_custom_plan')
      .eq('id', planId)
      .maybeSingle()
  }

  getManualApiKey(connectionId: string) {
    return this.supabaseService
      .getClient()
      .from('connections_stripe_manual')
      .select('api_key')
      .eq('connection_id', connectionId)
      .maybeSingle()
  }

  getConnectAccessToken(connectionId: string) {
    return this.supabaseService
      .getClient()
      .from('connections_stripe')
      .select('access_token')
      .eq('connection_id', connectionId)
      .maybeSingle()
  }

  getManualApiKeyWithUserId(connectionId: string) {
    return this.supabaseService
      .getClient()
      .from('connections_stripe_manual')
      .select('api_key, connections!inner(user_id)')
      .eq('connection_id', connectionId)
      .maybeSingle()
  }

  getManualCredentialByAccount(stripeAccountId: string) {
    return this.supabaseService
      .getClient()
      .from('connections_stripe_manual')
      .select('api_key, connections!inner(user_id)')
      .eq('stripe_account_id', stripeAccountId)
      .limit(1)
      .maybeSingle()
  }

  getOAuthCredentialByAccount(stripeAccountId: string) {
    return this.supabaseService
      .getClient()
      .from('connections_stripe')
      .select('access_token, connections!inner(user_id)')
      .eq('stripe_account_id', stripeAccountId)
      .limit(1)
      .maybeSingle()
  }

  findStripeAccountId(connectionId: string, table: StripeCredentialTable) {
    return this.supabaseService
      .getClient()
      .from(table)
      .select('stripe_account_id')
      .eq('connection_id', connectionId)
      .maybeSingle()
  }

  /** Which of these Stripe accounts are test mode / sandboxes. */
  findStripeAccountModes(stripeAccountIds: string[]) {
    return this.supabaseService
      .getClient()
      .from('stripe_accounts')
      .select('id, livemode')
      .in('id', stripeAccountIds)
  }

  findCredentialContext(connectionId: string, table: StripeCredentialTable) {
    return this.supabaseService
      .getClient()
      .from(table)
      .select('stripe_account_id, tracked_product_ids')
      .eq('connection_id', connectionId)
      .maybeSingle()
  }

  findTrackedProductIds(connectionId: string, table: StripeCredentialTable) {
    return this.supabaseService
      .getClient()
      .from(table)
      .select('tracked_product_ids')
      .eq('connection_id', connectionId)
      .maybeSingle()
  }

  updateTrackedProductIds(
    connectionId: string,
    table: StripeCredentialTable,
    productIds: string[],
  ) {
    return this.supabaseService
      .getClient()
      .from(table)
      .update({ tracked_product_ids: productIds })
      .eq('connection_id', connectionId)
  }

  findConnectionIdsByStripeAccount(stripeAccountId: string) {
    const client = this.supabaseService.getClient()
    return Promise.all([
      client
        .from('connections_stripe_manual')
        .select('connection_id')
        .eq('stripe_account_id', stripeAccountId),
      client
        .from('connections_stripe')
        .select('connection_id')
        .eq('stripe_account_id', stripeAccountId),
    ])
  }
}
