import { Injectable, Logger } from '@nestjs/common'
import { SupabaseService } from '../supabase/supabase.service'
import { UserSettingsService } from '../user-settings/user-settings.service'

/**
 * Which connections count for a project — THE place these rules live.
 *
 * A connection is either scoped to one project (`project_id = <id>`) or
 * "Common" (`project_id IS NULL`, shared by all of the user's projects).
 * Features disagree on whether Common counts, on purpose; the rules below
 * are today's behaviour, centralised — changing one is a product decision.
 *
 *   traffic  (overview chart, sources, countries, pages, users, workspace
 *            visitors) — ONE provider, in this order:
 *              1. the user's preferred traffic connection (Settings), if
 *                 it's GA / PostHog and is this project's or Common —
 *                 the deliberate opt-in for "one connection powers every
 *                 project";
 *              2. else the oldest GA connection scoped to this project;
 *              3. else the oldest PostHog connection scoped to this project.
 *            Common is otherwise EXCLUDED: our PostHog queries have no
 *            per-domain filter, so a Common PostHog showed identical
 *            numbers on every project and users read it as a bug.
 *
 *   revenue  (overview revenue line / bars) — every Stripe connection
 *            (OAuth `stripe` + API-key `stripe_manual`) scoped to this
 *            project OR Common. Stripe data is per-account (no mixing
 *            problem; duplicates are deduped per account by the caller),
 *            and the per-tile Stripe views ignore scoping entirely, so
 *            excluding Common here made the chart disagree with the tiles.
 *
 *   people   (people sync) — Stripe + PostHog connections scoped to this
 *            project ONLY. Including Common dumped the same people into
 *            every new project on first load.
 *
 *   list     (project Connections page; which connection a view / project
 *            setting may use) — every connection scoped to this project
 *            OR Common.
 */
export type ConnectionPurpose = 'traffic' | 'revenue' | 'people' | 'list'

/** Connection types each purpose considers, in priority order (null = all). */
export const PURPOSE_TYPES: Record<ConnectionPurpose, readonly string[] | null> = {
  traffic: ['google_analytics', 'posthog'],
  revenue: ['stripe', 'stripe_manual', 'polar'],
  people: ['stripe', 'stripe_manual', 'posthog'],
  list: null,
}

/** Whether Common (project_id NULL) connections count for each purpose. */
export const PURPOSE_INCLUDES_COMMON: Record<ConnectionPurpose, boolean> = {
  traffic: false, // except the explicit preference — see above
  revenue: true,
  people: false,
  list: true,
}

export interface ScopedConnection {
  id: string
  type: string
  project_id: string | null
  created_at?: string
}

/** Does a connection with `connectionProjectId` count for `projectId` under `purpose`? */
export function isInProjectScope(
  connectionProjectId: string | null | undefined,
  projectId: string,
  purpose: ConnectionPurpose,
): boolean {
  if (connectionProjectId == null) return PURPOSE_INCLUDES_COMMON[purpose]
  return connectionProjectId === projectId
}

/**
 * Traffic priority (see the module doc): the preferred connection first
 * (when it's an eligible GA / PostHog connection), then project-scoped GA,
 * then project-scoped PostHog, oldest first within a type.
 */
export function orderTrafficCandidates(
  projectScoped: ScopedConnection[],
  preferred: ScopedConnection | null,
  projectId: string,
): ScopedConnection[] {
  const types = PURPOSE_TYPES.traffic as readonly string[]
  const out: ScopedConnection[] = []
  if (
    preferred &&
    types.includes(preferred.type) &&
    (preferred.project_id == null || preferred.project_id === projectId)
  ) {
    out.push(preferred)
  }
  const byAge = (a: ScopedConnection, b: ScopedConnection) =>
    String(a.created_at ?? '').localeCompare(String(b.created_at ?? ''))
  for (const type of types) {
    for (const c of projectScoped.filter(c => c.type === type && c.project_id === projectId).sort(byAge)) {
      if (!out.some(o => o.id === c.id)) out.push(c)
    }
  }
  return out
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

@Injectable()
export class ConnectionScopeService {
  private readonly logger = new Logger(ConnectionScopeService.name)

  constructor(
    private readonly supabaseService: SupabaseService,
    private readonly userSettings: UserSettingsService,
  ) {}

  /**
   * The user's connections that count for `projectId` under `purpose`
   * (rules in the module doc). For 'traffic' the list is in priority
   * order and callers use the first entry; for the others it's oldest
   * first. Throws on a database error.
   *
   * `preferred` (traffic only): the user's preferred traffic connection
   * when the caller already loaded it via `preferredTrafficConnection` —
   * lets a caller resolving many projects read user settings once instead
   * of once per project. Omit it to have it looked up here.
   */
  async resolveProjectConnections(
    userId: string,
    projectId: string,
    purpose: ConnectionPurpose,
    preferred?: ScopedConnection | null,
  ): Promise<ScopedConnection[]> {
    // projectId ends up in a PostgREST filter string — only ever a UUID.
    if (!UUID.test(projectId)) return []

    let query = this.supabaseService
      .getClient()
      .from('connections')
      .select('id, type, project_id, created_at')
      .eq('user_id', userId)
    const types = PURPOSE_TYPES[purpose]
    if (types) query = query.in('type', [...types])
    query = PURPOSE_INCLUDES_COMMON[purpose]
      ? query.or(`project_id.eq.${projectId},project_id.is.null`)
      : query.eq('project_id', projectId)
    const { data, error } = await query.order('created_at', { ascending: true })
    if (error) throw new Error(error.message)
    const rows = (data ?? []) as ScopedConnection[]

    if (purpose !== 'traffic') return rows
    return orderTrafficCandidates(
      rows,
      preferred !== undefined ? preferred : await this.preferredTrafficConnection(userId),
      projectId,
    )
  }

  /** The user's preferred traffic connection (from user settings), or null. */
  async preferredTrafficConnection(userId: string): Promise<ScopedConnection | null> {
    const { preferredTrafficConnectionId } = await this.userSettings.get(userId)
    if (!preferredTrafficConnectionId) return null
    const { data, error } = await this.supabaseService
      .getClient()
      .from('connections')
      .select('id, type, project_id, created_at')
      .eq('id', preferredTrafficConnectionId)
      .eq('user_id', userId)
      .maybeSingle()
    if (error) {
      this.logger.warn(`preferred traffic connection lookup failed: ${error.message}`)
      return null
    }
    return (data as ScopedConnection | null) ?? null
  }
}
