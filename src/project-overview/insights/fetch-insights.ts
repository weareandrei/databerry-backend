import {
  comparisonPeriod,
  daysInPeriod,
  periodsBetween,
  type ComparePeriod,
  type Period,
} from '../../common/periods'
import { dateStrInTz, todayInTz } from '../../common/tz'
import type { ScopedConnection } from '../../connections/connection-scope'
import type { ProjectsRepository } from '../../projects/projects.repository'
import type { IssuesPeriod } from '../../sentry/sentry-api.client'
import type { SentryViewsService } from '../../sentry/views/views.service'
import { fetchCampaignsPanel } from '../campaigns/campaigns-panel'
import { dailyRevenue, valueOfPeriod } from '../chart/metric-by-period'
import type { OverviewInsight, TrafficProvider } from '../overview-types'
import { callProvider, type OverviewDeps } from '../provider-call'
import { fetchProjectCharges } from '../revenue/project-charges'
import { fetchSourcesPanel } from '../traffic/traffic-panels'
import { fetchVisitorsByPeriod } from '../traffic/visitors-by-period'
import { pickInsights, type ProjectFacts } from './pick-insights'

/** Every project costs several calls to other tools. The oldest ones come first. */
const MAX_PROJECTS = 5
const MAX_SOURCES = 50
/** A slow tool is left out instead of holding up the rest. */
const TIMEOUT_MS = 20_000

/** Sentry only looks back from now, over one of these. */
function errorPeriod(days: number): { period: IssuesPeriod; label: string } {
  if (days <= 1) return { period: '24h', label: 'in the last 24 hours' }
  if (days <= 7) return { period: '7d', label: 'in the last 7 days' }
  if (days <= 30) return { period: '30d', label: 'in the last 30 days' }
  return { period: '90d', label: 'in the last 90 days' }
}

/** How the app names a project: its website, else its name. */
export function projectLabel(name: string, websiteUrl: string | null): string {
  const url = websiteUrl?.trim()
  if (!url) return name
  try {
    const host = new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`).host
    return host.replace(/^www\./i, '') || name
  } catch {
    return name
  }
}

/** What's worth knowing across the user's projects for these days. */
export async function fetchInsights(
  deps: OverviewDeps,
  projectsRepository: ProjectsRepository,
  sentryViews: SentryViewsService,
  userId: string,
  range: Period,
  tz: string,
  period?: ComparePeriod,
): Promise<OverviewInsight[]> {
  const { data, error } = await projectsRepository.findByUserId(userId)
  if (error) throw new Error(error.message)
  const projects = (data ?? []).slice(0, MAX_PROJECTS)
  if (projects.length === 0) return []

  const preferred = await deps.scope.preferredTrafficConnection(userId)
  const connections = await Promise.all(
    projects.map(p => fetchConnections(deps, userId, p.id as string, preferred)),
  )
  // A connection shared by several projects gives them all the same numbers.
  // It speaks for the first one only, or the same news would come up twice.
  const seen = new Set<string>()
  const claim = (conns: { id: string }[]) => {
    const key = conns.map(c => c.id).sort().join()
    if (key === '' || seen.has(key)) return false
    seen.add(key)
    return true
  }

  const days = daysInPeriod(range)
  // The same days the headline numbers are compared with.
  const before = comparisonPeriod(range, period)
  const running = range.to === todayInTz(tz)
  const errors = errorPeriod(days)
  const facts = await Promise.all(
    projects.map(async (project, i): Promise<ProjectFacts> => {
      const projectId = project.id as string
      const { traffic, revenue, sentry } = connections[i]
      const provider = traffic[0] && claim([traffic[0]]) ? toProvider(traffic[0]) : null
      const stripe = claim(revenue) ? revenue : []
      const issues = running ? sentry.filter(c => claim([c])) : []
      // Costs are in GA, visitors' campaigns in PostHog, payments in Stripe.
      const hasAds =
        stripe.length > 0 &&
        ['google_analytics', 'posthog'].every(type => traffic.some(c => c.type === type))

      const attempt = <T>(what: string, work: () => Promise<T>) =>
        orNothing(deps, `${what} for insights (project=${projectId})`, work)
      const [visitors, sources, revenueMove, campaigns, errorLists] = await Promise.all([
        provider ? attempt('visitors', () => visitorsMove(deps, provider, before, range, tz)) : undefined,
        provider ? attempt('sources', () => sourceMoves(deps, provider, before, range, tz)) : undefined,
        stripe.length ? attempt('revenue', () => fetchRevenueMove(deps, stripe, before, range, tz)) : undefined,
        hasAds ? attempt('campaigns', () => campaignResults(deps, userId, projectId, range, tz)) : undefined,
        Promise.all(
          issues.map(c =>
            attempt('errors', () => topErrors(deps, sentryViews, c.id, userId, errors.period)),
          ),
        ),
      ])
      return {
        projectId,
        name: projectLabel(project.name as string, (project.website_url as string | null) ?? null),
        visitors,
        sources,
        revenue: revenueMove,
        campaigns,
        errors: errorLists.flatMap(e => e ?? []),
      }
    }),
  )
  return pickInsights(facts, { days, running, errorPeriod: errors.label })
}

async function fetchConnections(
  deps: OverviewDeps,
  userId: string,
  projectId: string,
  preferred: ScopedConnection | null,
) {
  const [traffic, revenue, all] = await Promise.all([
    deps.scope.resolveProjectConnections(userId, projectId, 'traffic', preferred),
    deps.scope.resolveProjectConnections(userId, projectId, 'revenue'),
    deps.scope.resolveProjectConnections(userId, projectId, 'list'),
  ])
  return { traffic, revenue, sentry: all.filter(c => c.type === 'sentry') }
}

function toProvider(c: ScopedConnection): TrafficProvider {
  return { type: c.type as TrafficProvider['type'], connectionId: c.id }
}

/** The result, or undefined when it failed or took too long. */
async function orNothing<T>(
  { logger }: OverviewDeps,
  what: string,
  work: () => Promise<T>,
): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      work(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timed out')), TIMEOUT_MS)
      }),
    ])
  } catch (err) {
    logger.warn(`${what} failed: ${String(err)}`)
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

async function visitorsMove(
  deps: OverviewDeps,
  provider: TrafficProvider,
  before: Period,
  range: Period,
  tz: string,
): Promise<ProjectFacts['visitors']> {
  const visitors = await fetchVisitorsByPeriod(deps, provider, periodsBetween(before, range), tz)
  return visitors ? { was: visitors[0], now: visitors[visitors.length - 1] } : undefined
}

async function sourceMoves(
  deps: OverviewDeps,
  provider: TrafficProvider,
  before: Period,
  range: Period,
  tz: string,
): Promise<ProjectFacts['sources']> {
  const [now, was] = await Promise.all(
    [range, before].map(p => fetchSourcesPanel(deps, provider, p.from, p.to, MAX_SOURCES, tz)),
  )
  // A failed half would look like everything came or went at once.
  if (now.providerStatus !== 'ok' || was.providerStatus !== 'ok') return undefined
  const earlier = new Map(was.sources.map(s => [s.source, s]))
  const gone = was.sources.filter(s => !now.sources.some(n => n.source === s.source))
  return [
    ...now.sources.map(s => ({ ...s, now: s.visitors, was: earlier.get(s.source)?.visitors ?? 0 })),
    ...gone.map(s => ({ ...s, now: 0, was: s.visitors })),
  ].map(({ source, label, now, was }) => ({ source, label, now, was }))
}

async function fetchRevenueMove(
  deps: OverviewDeps,
  stripe: { id: string }[],
  before: Period,
  range: Period,
  tz: string,
): Promise<ProjectFacts['revenue']> {
  const charges = await fetchProjectCharges(deps, stripe, before.from, range.to, tz, ' (insights)')
  if (!charges || charges.failed) return undefined
  const parts = dailyRevenue(charges, tz)
  return {
    now: valueOfPeriod(parts, range) ?? 0,
    was: valueOfPeriod(parts, before) ?? 0,
    currency: charges.currency,
    // Not the days in between, when `before` is the same days of last month.
    payments: charges.rows.filter(r => {
      const day = dateStrInTz(new Date(r.created), tz)
      return (day >= before.from && day <= before.to) || (day >= range.from && day <= range.to)
    }).length,
  }
}

async function campaignResults(
  deps: OverviewDeps,
  userId: string,
  projectId: string,
  range: Period,
  tz: string,
): Promise<ProjectFacts['campaigns']> {
  const panel = await fetchCampaignsPanel(deps, userId, projectId, range.from, range.to, tz)
  // Spend in one currency and revenue in another can't be compared.
  if (panel.spendCurrency !== panel.revenueCurrency) return undefined
  return panel.campaigns.map(({ key, name, spend, revenue }) => ({
    key,
    name,
    spend,
    revenue,
    currency: panel.revenueCurrency,
  }))
}

async function topErrors(
  deps: OverviewDeps,
  sentryViews: SentryViewsService,
  connectionId: string,
  userId: string,
  period: IssuesPeriod,
): Promise<ProjectFacts['errors']> {
  const res = await callProvider(deps, connectionId, () =>
    sentryViews.fetchIssuesList(connectionId, userId, period, 'frequent'),
  )
  if (!res.ok) return undefined
  return res.value.map(i => ({ id: i.id, count: Number(i.count) || 0, level: i.level }))
}
