import type { ScopedConnection } from '../connections/connection-scope'
import type { ProjectsRepository } from '../projects/projects.repository'
import type { TrafficProvider } from './overview-types'
import type { OverviewDeps } from './provider-call'
import { fetchVisitorsTotal } from './traffic/traffic-metrics'
import { fetchStripeRevenueForWorkspace } from './revenue/stripe-revenue'

/**
 * Workspace-level greeting totals for the hub home page: unique
 * visitors + Stripe revenue across ALL of the user's projects for
 * the selected date range.
 *
 * Dedup rules (so Common / preferred connections don't inflate the
 * headline when the same connection powers multiple projects):
 *   - Traffic: one visitors fetch per distinct traffic connection.
 *   - Revenue: same Stripe-account / product-filter dedup as the
 *     per-project chart, applied once across every Stripe connection
 *     the user owns.
 */
export async function fetchWorkspaceTotals(
  deps: OverviewDeps,
  projectsRepository: ProjectsRepository,
  pickTrafficProvider: (
    userId: string,
    projectId: string,
    preferred: ScopedConnection | null,
  ) => Promise<TrafficProvider | null>,
  userId: string,
  dateFrom: string,
  dateTo: string,
  tz: string,
): Promise<{ totalVisitors: number; totalRevenue: number; revenueCurrency: string | null }> {
  deps.logger.log(
    `fetchWorkspaceTotals  ${dateFrom}→${dateTo} tz=${tz}`,
  )

  const { data: projects, error } = await projectsRepository.findByUserId(userId)
  if (error) {
    deps.logger.warn(`workspace totals projects list failed: ${error.message}`)
    return { totalVisitors: 0, totalRevenue: 0, revenueCurrency: null }
  }

  const projectList = projects ?? []
  // The preferred traffic connection comes from user settings, which are
  // the same for every project — read them once, not once per project.
  const preferred =
    projectList.length > 0 ? await deps.scope.preferredTrafficConnection(userId) : null

  // Resolve every project's provider in parallel, then dedup in project
  // order so the result matches the old one-by-one loop.
  const providers = await Promise.all(
    projectList.map(project => pickTrafficProvider(userId, project.id as string, preferred)),
  )
  const seenTrafficConnections = new Set<string>()
  const distinctProviders: TrafficProvider[] = []
  for (const provider of providers) {
    if (!provider || seenTrafficConnections.has(provider.connectionId)) continue
    seenTrafficConnections.add(provider.connectionId)
    distinctProviders.push(provider)
  }

  // Visitors per distinct connection and the Stripe revenue are
  // independent — fetch them all at once.
  const [visitorCounts, revenue] = await Promise.all([
    Promise.all(distinctProviders.map(p => fetchVisitorsTotal(deps, p, dateFrom, dateTo, tz))),
    fetchStripeRevenueForWorkspace(deps, userId, dateFrom, dateTo, tz),
  ])
  let totalVisitors = 0
  for (const n of visitorCounts) {
    if (n != null) totalVisitors += n
  }

  // `revenueCurrency` is additive on the wire (lower-case ISO code).
  return { totalVisitors, totalRevenue: revenue.total, revenueCurrency: revenue.currency }
}
