import type { ScopedConnection } from '../connections/connection-scope'
import type { ProjectsRepository } from '../projects/projects.repository'
import { comparisonPeriod, periodsBetween, type ComparePeriod, type Period } from '../common/periods'
import type {
  OverviewProviderStatus,
  TrafficProvider,
  WorkspaceTotals,
  WorkspaceTotalsWithPrevious,
  WorkspaceTrafficIssue,
} from './overview-types'
import type { OverviewDeps } from './provider-call'
import { minorUnits } from '../stripe/views/currency'
import { addDaysToDateStr, localMidnightUtc } from '../common/tz'
import { fetchProjectCharges } from './revenue/project-charges'
import { fetchSubscriptionTotals } from './revenue/subscriptions'
import { fetchVisitorsTotal } from './traffic/traffic-metrics'
import { fetchVisitorsByPeriod } from './traffic/visitors-by-period'
import {
  fetchStripeRevenueByPeriodForWorkspace,
  fetchStripeRevenueForWorkspace,
} from './revenue/stripe-revenue'

export type PickTrafficProvider = (
  userId: string,
  projectId: string,
  preferred: ScopedConnection | null,
) => Promise<TrafficProvider | null>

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
  pickTrafficProvider: PickTrafficProvider,
  userId: string,
  dateFrom: string,
  dateTo: string,
  tz: string,
): Promise<WorkspaceTotals> {
  deps.logger.log(
    `fetchWorkspaceTotals  ${dateFrom}→${dateTo} tz=${tz}`,
  )

  const distinctProviders = await distinctTrafficProviders(
    deps,
    projectsRepository,
    pickTrafficProvider,
    userId,
  )
  if (!distinctProviders) return { totalVisitors: 0, totalRevenue: 0, revenueCurrency: null }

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

/**
 * The same totals next to as many days before (`comparisonPeriod`). Both
 * stretches come from one call per tool: if it fails, neither counts, so a
 * hiccup never reads as a drop.
 */
export async function fetchWorkspaceTotalsWithPrevious(
  deps: OverviewDeps,
  projectsRepository: ProjectsRepository,
  pickTrafficProvider: PickTrafficProvider,
  userId: string,
  dateFrom: string,
  dateTo: string,
  tz: string,
  period?: ComparePeriod,
): Promise<WorkspaceTotalsWithPrevious> {
  deps.logger.log(`fetchWorkspaceTotals  ${dateFrom}→${dateTo} tz=${tz} (with previous)`)
  const range = { from: dateFrom, to: dateTo }
  const before = comparisonPeriod(range, period)
  const periods = periodsBetween(before, range)
  const last = periods.length - 1
  const [providers, revenue, subscriptions, customers] = await Promise.all([
    distinctTrafficProviders(deps, projectsRepository, pickTrafficProvider, userId),
    fetchStripeRevenueByPeriodForWorkspace(deps, userId, periods, tz),
    fetchWorkspaceSubscriptions(deps, userId, range, tz),
    fetchWorkspaceCustomers(deps, userId, before, range, tz),
  ])
  const traffic = await fetchWorkspaceVisitors(deps, providers, periods, tz)
  return {
    totalVisitors: traffic.totals?.[last] ?? null,
    totalRevenue: revenue.totals[last],
    revenueCurrency: revenue.currency,
    // Nobody at all means the tools weren't counting yet.
    previousVisitors: traffic.totals?.[0] || null,
    previousRevenue: revenue.connected ? revenue.totals[0] : null,
    previousFrom: before.from,
    previousTo: before.to,
    hasRevenueSource: revenue.connected,
    hasTrafficSource: providers === null ? null : providers.length > 0,
    trafficIssues: traffic.issues,
    ...subscriptions,
    ...customers,
  }
}

/** A slow analytics tool is left out instead of holding up the home page. */
const TRAFFIC_TIMEOUT_MS = 20_000

/**
 * Visitors of each period, added up over the traffic connections. One that
 * fails or is too slow is left out of every period, so the change stays like
 * for like, and is named in `issues` so the total doesn't pass for all of
 * them. null when there's nothing to add up: no projects list, no traffic
 * connection, or none of them answered.
 */
async function fetchWorkspaceVisitors(
  deps: OverviewDeps,
  providers: TrafficProvider[] | null,
  periods: Period[],
  tz: string,
): Promise<{ totals: number[] | null; issues: WorkspaceTrafficIssue[] }> {
  if (!providers || providers.length === 0) return { totals: null, issues: [] }
  const results = await Promise.all(
    providers.map(async provider => {
      const ctx: { trafficStatus: OverviewProviderStatus | null } = { trafficStatus: null }
      const visitors = await withTimeout(
        fetchVisitorsByPeriod(deps, provider, periods, tz, ctx),
        TRAFFIC_TIMEOUT_MS,
      )
      return { provider, visitors, status: ctx.trafficStatus }
    }),
  )
  const issues: WorkspaceTrafficIssue[] = []
  let totals: number[] | null = null
  for (const { provider, visitors, status } of results) {
    if (!visitors) {
      issues.push({
        connectionId: provider.connectionId,
        type: provider.type,
        // No answer yet when we gave up.
        status: status && status !== 'ok' ? status : 'timeout',
      })
      continue
    }
    totals = (totals ?? periods.map(() => 0)).map((sum, i) => sum + (visitors[i] ?? 0))
  }
  return { totals, issues }
}

/** The result, or null when it takes longer than `ms`. */
async function withTimeout<T>(work: Promise<T | null>, ms: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      work,
      new Promise<null>(resolve => {
        timer = setTimeout(() => resolve(null), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Different people who paid, in `range` and in `before`; a charge with no
 * customer counts as one person. Payments between the two (when `before`
 * is the same days of last month, say) count in neither.
 */
async function fetchWorkspaceCustomers(
  deps: OverviewDeps,
  userId: string,
  before: { from: string; to: string },
  range: { from: string; to: string },
  tz: string,
): Promise<Pick<WorkspaceTotalsWithPrevious, 'customers' | 'previousCustomers'>> {
  const none = { customers: null, previousCustomers: null }
  const { data: conns } = await deps.connectionsRepository.findStripeConnectionsForUser(userId)
  if (!conns || conns.length === 0) return none
  const charges = await fetchProjectCharges(
    deps,
    conns.map(c => ({ id: c.id as string })),
    before.from,
    range.to,
    tz,
    ' (workspace customers)',
  )
  if (!charges || charges.failed) return none
  const beforeEnd = localMidnightUtc(addDaysToDateStr(before.to, 1), tz).getTime()
  const rangeStart = localMidnightUtc(range.from, tz).getTime()
  const people = [new Set<string>(), new Set<string>()]
  charges.rows.forEach((r, i) => {
    const at = Date.parse(r.created)
    const index = at >= rangeStart ? 1 : at < beforeEnd ? 0 : -1
    if (index >= 0) people[index].add(r.customerId ?? `charge-${i}`)
  })
  return { customers: people[1].size, previousCustomers: people[0].size }
}

/** Recurring revenue and subscribers of every Stripe account the user has, each account once. */
async function fetchWorkspaceSubscriptions(
  deps: OverviewDeps,
  userId: string,
  range: { from: string; to: string },
  tz: string,
): Promise<
  Pick<WorkspaceTotalsWithPrevious, 'mrr' | 'previousMrr' | 'subscribers' | 'previousSubscribers'>
> {
  const none = { mrr: null, previousMrr: null, subscribers: null, previousSubscribers: null }
  const { data: conns } = await deps.connectionsRepository.findStripeConnectionsForUser(userId)
  if (!conns || conns.length === 0) return none
  const totals = await fetchSubscriptionTotals(
    deps,
    conns.map(c => ({ id: c.id as string })),
    range,
    tz,
  )
  if (!totals) return none
  const divisor = minorUnits(totals.currency)
  return {
    mrr: totals.mrrCents / divisor,
    previousMrr: totals.previousMrrCents / divisor,
    subscribers: totals.subscribers,
    previousSubscribers: totals.previousSubscribers,
  }
}

/** Every traffic connection the user's projects use, once each; null = projects couldn't be read. */
async function distinctTrafficProviders(
  deps: OverviewDeps,
  projectsRepository: ProjectsRepository,
  pickTrafficProvider: PickTrafficProvider,
  userId: string,
): Promise<TrafficProvider[] | null> {
  const { data: projects, error } = await projectsRepository.findByUserId(userId)
  if (error) {
    deps.logger.warn(`workspace totals projects list failed: ${error.message}`)
    return null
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
  return distinctProviders
}
