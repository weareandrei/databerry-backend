import { BadRequestException, Injectable, Logger } from '@nestjs/common'
import { SupabaseService } from '../supabase/supabase.service'
import { OwnershipService } from '../common/ownership.service'
import { getPrimaryFrontendUrl } from '../common/frontend-url'
import { isMissingColumnError, warnOnce } from '../common/schema-compat'
import { PlanLimitsService } from './plan-limits'

/**
 * What an OAuth flow should do when it comes back, captured at
 * `/<provider>/oauth/start` and stored on the provider's oauth-state row
 * (columns added by scripts/2026-12-oauth-context.sql):
 *
 *   projectId              — create the new connection scoped to this
 *                            project (null → Common, today's behaviour).
 *   reconnectConnectionId  — don't create anything: replace the
 *                            credentials of this existing connection
 *                            (same type, same owner) so its views keep
 *                            working.
 *   returnTo               — frontend path to land on afterwards instead
 *                            of /hub/connections (see `sanitizeReturnTo`).
 */
export interface OAuthContext {
  projectId: string | null
  reconnectConnectionId: string | null
  returnTo: string | null
}

export const EMPTY_OAUTH_CONTEXT: OAuthContext = {
  projectId: null,
  reconnectConnectionId: null,
  returnTo: null,
}

const DEFAULT_RETURN_TO = '/hub/connections'

/**
 * Accept only an in-app path we're happy to redirect to: starts with
 * `/hub` or `/onboarding` (as a whole segment), no `//` anywhere (no
 * protocol-relative URLs, no path tricks), no backslashes, no scheme, no
 * whitespace / control characters, at most 512 chars. Anything else → null
 * (caller decides whether that's an error).
 */
export function sanitizeReturnTo(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const value = raw.trim()
  if (!value || value.length > 512) return null
  if (!/^\/(hub|onboarding)(?=$|[/?#])/.test(value)) return null
  if (value.includes('//') || value.includes('\\')) return null
  if (/[\s\u0000-\u001f\u007f]/.test(value)) return null
  // A ':' before any '?' / '#' would make some parsers see a scheme or port.
  const pathPart = value.split(/[?#]/, 1)[0]
  if (pathPart.includes(':')) return null
  return value
}

/**
 * Frontend URL to send the browser to after an OAuth callback: `returnTo`
 * (or /hub/connections) on the primary frontend origin, with `params`
 * added to whatever query string `returnTo` already has.
 */
export function buildOAuthRedirect(
  returnTo: string | null,
  params: Record<string, string | null | undefined>,
  frontendUrl: string = getPrimaryFrontendUrl(),
): string {
  const base = new URL(frontendUrl)
  const target = new URL(sanitizeReturnTo(returnTo) ?? DEFAULT_RETURN_TO, base)
  // Belt and braces: never leave the frontend origin.
  if (target.origin !== base.origin) return buildOAuthRedirect(null, params, frontendUrl)
  for (const [key, value] of Object.entries(params)) {
    if (value != null) target.searchParams.set(key, value)
  }
  return target.toString()
}

/** Read the context columns off an oauth-state row (absent columns → null). */
export function contextFromStateRow(row: Record<string, unknown> | null | undefined): OAuthContext {
  if (!row) return EMPTY_OAUTH_CONTEXT
  const str = (v: unknown) => (typeof v === 'string' && v ? v : null)
  return {
    projectId: str(row.project_id),
    reconnectConnectionId: str(row.reconnect_connection_id),
    returnTo: sanitizeReturnTo(row.return_to),
  }
}

/**
 * Shared plumbing for the GA / Calendly / Sentry / Stripe OAuth flows.
 */
@Injectable()
export class OAuthContextService {
  private readonly logger = new Logger(OAuthContextService.name)

  constructor(
    private readonly supabaseService: SupabaseService,
    private readonly ownership: OwnershipService,
    private readonly planLimits: PlanLimitsService,
  ) {}

  /**
   * Validate the optional `/oauth/start` query params. `projectId` must
   * be the user's project; `reconnectConnectionId` must be the user's
   * connection of one of `types`; `returnTo` must pass `sanitizeReturnTo`.
   * Invalid values are 400 / 404 — never silently ignored, so a broken
   * frontend link is noticed instead of creating the wrong thing. A new
   * (not reconnect) connection past the plan's allowance is a 403.
   */
  async resolveStart(
    userId: string,
    types: string[],
    query: { projectId?: string; reconnectConnectionId?: string; returnTo?: string },
  ): Promise<OAuthContext> {
    const projectId = query.projectId?.trim() || null
    const reconnectConnectionId = query.reconnectConnectionId?.trim() || null
    let returnTo: string | null = null
    if (query.returnTo != null && query.returnTo !== '') {
      returnTo = sanitizeReturnTo(query.returnTo)
      if (!returnTo) {
        throw new BadRequestException(
          'returnTo must be a relative path starting with /hub or /onboarding.',
        )
      }
    }
    if (reconnectConnectionId) {
      const conn = await this.ownership.getOwnedConnection(reconnectConnectionId, userId)
      if (!types.includes(conn.type)) {
        throw new BadRequestException(
          `Connection ${reconnectConnectionId} is a ${conn.type} connection and can't be reconnected here.`,
        )
      }
      // A reconnect keeps the connection's own project; projectId is moot.
      return { projectId: null, reconnectConnectionId, returnTo }
    }
    if (projectId) await this.ownership.assertProject(projectId, userId)
    // A new connection must fit the plan — checked before the user is sent
    // to the provider, so they don't consent only to be refused afterwards.
    await this.planLimits.assertCanAddConnection(userId, types[0])
    return { projectId, reconnectConnectionId: null, returnTo }
  }

  /**
   * Insert an oauth-state row with the context columns. If the columns
   * don't exist yet (script not applied), insert without them — the flow
   * then behaves exactly as before (new Common connection, default
   * landing page).
   */
  async insertState(
    table: string,
    row: Record<string, unknown>,
    ctx: OAuthContext,
  ): Promise<{ error: { message: string; code?: string } | null }> {
    const client = this.supabaseService.getClient()
    const hasContext = ctx.projectId || ctx.reconnectConnectionId || ctx.returnTo
    if (!hasContext) return client.from(table).insert(row)
    const { error } = await client.from(table).insert({
      ...row,
      project_id: ctx.projectId,
      reconnect_connection_id: ctx.reconnectConnectionId,
      return_to: ctx.returnTo,
    })
    if (!error || !isMissingColumnError(error)) return { error }
    warnOnce(
      this.logger,
      `oauth_context_${table}`,
      `${table} has no project_id / reconnect_connection_id / return_to columns — OAuth ` +
        'flows ignore projectId / reconnect / returnTo. Apply scripts/2026-12-oauth-context.sql.',
    )
    return client.from(table).insert(row)
  }

  /**
   * The connection an OAuth callback should reconnect in place, re-checked
   * at callback time (it may have been deleted meanwhile): must still be
   * the user's, and of `type`. Null → fall back to creating a new one.
   */
  async reconnectTarget(ctx: OAuthContext, userId: string, type: string): Promise<string | null> {
    if (!ctx.reconnectConnectionId) return null
    const { data, error } = await this.supabaseService
      .getClient()
      .from('connections')
      .select('id, type')
      .eq('id', ctx.reconnectConnectionId)
      .eq('user_id', userId)
      .maybeSingle()
    if (error || !data || data.type !== type) {
      this.logger.warn(
        `OAuth reconnect target ${ctx.reconnectConnectionId} is gone or not a ${type} connection — creating a new one`,
      )
      return null
    }
    return data.id as string
  }

  /**
   * Replace the credential row of `connectionId` in `table` (update, or
   * insert when the row is missing — e.g. an orphaned connection).
   */
  async replaceCredentials(
    table: string,
    connectionId: string,
    row: Record<string, unknown>,
  ): Promise<{ error: { message: string } | null }> {
    const client = this.supabaseService.getClient()
    const { data, error } = await client
      .from(table)
      .update(row)
      .eq('connection_id', connectionId)
      .select('connection_id')
    if (error) return { error }
    if (data && data.length > 0) return { error: null }
    return client.from(table).insert({ connection_id: connectionId, ...row })
  }
}
