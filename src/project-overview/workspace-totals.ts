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
  pickTrafficProvider: (userId: string, projectId: string) => Promise<TrafficProvider | null>,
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

  const seenTrafficConnections = new Set<string>()
  let totalVisitors = 0

  for (const project of projects ?? []) {
    const projectId = project.id as string
    const provider = await pickTrafficProvider(userId, projectId)
    if (!provider || seenTrafficConnections.has(provider.connectionId)) continue
    seenTrafficConnections.add(provider.connectionId)

    const n = await fetchVisitorsTotal(deps, provider, dateFrom, dateTo, tz)
    if (n != null) totalVisitors += n
  }

  const revenue = await fetchStripeRevenueForWorkspace(deps, userId, dateFrom, dateTo, tz)

  // `revenueCurrency` is additive on the wire (lower-case ISO code).
  return { totalVisitors, totalRevenue: revenue.total, revenueCurrency: revenue.currency }
}
