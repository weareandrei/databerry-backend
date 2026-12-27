import { buildPeriodBuckets, type Period, type PeriodBucket } from '../../common/periods'
import { todayInTz } from '../../common/tz'
import type { DayBucketSize } from '../../common/types'
import { fetchPosthogSourcesByBucket } from '../../posthog/views/live/sources'
import type {
  BucketSourceMap,
  OverviewBucket,
  OverviewChartResponse,
  PeriodFetchContext,
  PrimaryMetric,
  SecondaryMetric,
} from '../overview-types'
import { callTraffic, healthFields, type OverviewDeps } from '../provider-call'
import { gaClientFor } from '../traffic/ga-traffic'
import { requirePosthog } from '../traffic/posthog-traffic'
import { fetchVisitorsTotal } from '../traffic/traffic-metrics'
import { fetchVisitorsByPeriod } from '../traffic/visitors-by-period'
import { assignSourceRows } from './chart-assembly'
import { fetchDailyParts, valueOfPeriod, type DailyMetric } from './metric-by-period'
import { whyUnavailable } from './unavailable-reason'

type Series = { values: (number | null)[]; total: number | null }

/**
 * The chart on whole days, weeks or months (`bucketSize`). Traffic and revenue
 * share one grid in the user's timezone, people are counted once per bucket,
 * and a rate is worked out from its parts. Sources only come with days: one
 * person can arrive from several in a week.
 */
export async function fetchPeriodChart(
  deps: OverviewDeps,
  ctx: PeriodFetchContext,
  range: Period,
  size: DayBucketSize,
  primaryMetric: PrimaryMetric,
  secondaryMetric: SecondaryMetric,
  now: Date = new Date(),
): Promise<OverviewChartResponse> {
  const allBuckets = buildPeriodBuckets(size, range, ctx.tz, now)
  // Only what has happened is read: the rest of the period stays as empty columns.
  const today = todayInTz(ctx.tz, now)
  const happened = allBuckets
    .filter(b => !b.future)
    .map(b => (b.to > today ? { ...b, to: today } : b))
  const dataRange: Period = { from: range.from, to: range.to > today ? today : range.to }

  const [primary, secondary, sources] =
    happened.length === 0
      ? [null, null, null]
      : await Promise.all([
          primaryMetric === 'visitors'
            ? visitorsSeries(deps, ctx, dataRange, happened)
            : dailySeries(deps, ctx, primaryMetric, dataRange, happened),
          secondaryMetric ? dailySeries(deps, ctx, secondaryMetric, dataRange, happened) : null,
          size === 'day' ? fetchDaySources(deps, ctx, primaryMetric, dataRange, happened) : null,
        ])

  const primaryUnavailable = !primary && happened.length > 0
  const secondaryUnavailable = !!secondaryMetric && !secondary
  const [primaryReason, secondaryReason] = await Promise.all([
    primaryUnavailable ? whyUnavailable(deps, ctx, primaryMetric) : undefined,
    secondaryUnavailable && secondaryMetric ? whyUnavailable(deps, ctx, secondaryMetric) : undefined,
  ])

  return {
    buckets: allBuckets.map((b, i): OverviewBucket => {
      const base = {
        label: b.label,
        start: b.from,
        ...(b.partial ? { partial: true as const } : {}),
      }
      // `happened` is the start of `allBuckets`: the same index.
      if (b.future) return { ...base, future: true, total: 0, bySource: [], secondary: null }
      const total = primary?.values[i] ?? 0
      return {
        ...base,
        total,
        bySource: size === 'day' ? bySourceOf(primaryMetric, total, sources?.[i]) : [],
        secondary: secondary?.values[i] ?? null,
      }
    }),
    totalPrimary: primary?.total ?? 0,
    totalSecondary: secondary?.total ?? null,
    // A period that hasn't started has nothing missing.
    primaryUnavailable: primaryUnavailable || undefined,
    secondaryUnavailable: secondaryUnavailable || undefined,
    ...(primaryReason ? { primaryUnavailableReason: primaryReason } : {}),
    ...(secondaryReason ? { secondaryUnavailableReason: secondaryReason } : {}),
    trafficProvider: ctx.provider?.type ?? null,
    ...(ctx.provider ? healthFields(ctx.provider, ctx.trafficStatus) : {}),
  }
}

async function dailySeries(
  deps: OverviewDeps,
  ctx: PeriodFetchContext,
  metric: DailyMetric,
  range: Period,
  buckets: PeriodBucket[],
): Promise<Series | null> {
  const parts = await fetchDailyParts(deps, ctx, metric, range)
  if (!parts) return null
  return { values: buckets.map(b => valueOfPeriod(parts, b)), total: valueOfPeriod(parts, range) }
}

async function visitorsSeries(
  deps: OverviewDeps,
  ctx: PeriodFetchContext,
  range: Period,
  buckets: PeriodBucket[],
): Promise<Series | null> {
  const { provider, tz } = ctx
  if (!provider) return null
  const [values, total] = await Promise.all([
    fetchVisitorsByPeriod(deps, provider, buckets, tz, ctx),
    fetchVisitorsTotal(deps, provider, range.from, range.to, tz, ctx),
  ])
  return values && total !== null ? { values, total } : null
}

/** Visitors (and PostHog's pageviews) per source and day. GA splits only visitors here. */
async function fetchDaySources(
  deps: OverviewDeps,
  ctx: PeriodFetchContext,
  metric: PrimaryMetric,
  { from, to }: Period,
  buckets: PeriodBucket[],
): Promise<BucketSourceMap[] | null> {
  const { provider } = ctx
  if (!provider || (metric !== 'visitors' && metric !== 'pageviews')) return null
  const ga = provider.type === 'google_analytics'
  if (ga && metric === 'pageviews') return null

  const res = await callTraffic(deps, ctx, provider.connectionId, async () => {
    if (ga) {
      const { client, propertyId } = await gaClientFor(deps.gaOAuthService, provider.connectionId)
      return client.fetchSourcesByBucket(propertyId, from, to, 'daily')
    }
    const client = await requirePosthog(deps.posthogCredentialsService, provider.connectionId)
    return fetchPosthogSourcesByBucket(client, from, to, 'daily', deps.logger, ctx.tz, metric)
  })
  if (!res.ok) return null
  const sources: BucketSourceMap[] = buckets.map(() => new Map())
  const keys = buckets.map(b => ({
    gaKey: b.from.replaceAll('-', ''),
    phHourlyKey: '',
    phDailyKey: b.from,
  }))
  const unused = buckets.map(() => 0)
  assignSourceRows(keys, unused, sources, res.value, ga ? 'ga' : 'posthog')
  return sources
}

/** Numbers without sources get one segment, like in the `mode` chart. */
const FLAT_SEGMENT: Record<PrimaryMetric, { source: string; label: string; color: string }> = {
  visitors: { source: 'total', label: 'Total', color: '#4f46e5' },
  pageviews: { source: 'total', label: 'Total', color: '#4f46e5' },
  conversions: { source: 'total', label: 'Conversions', color: '#4f46e5' },
  revenue: { source: 'revenue', label: 'Revenue', color: '#635bff' },
}

function bySourceOf(
  metric: PrimaryMetric,
  total: number,
  sources: BucketSourceMap | undefined,
): OverviewBucket['bySource'] {
  if (!sources) return total > 0 ? [{ ...FLAT_SEGMENT[metric], value: total }] : []
  return [...sources.entries()]
    .map(([source, s]) => ({ source, ...s }))
    .sort((a, b) => b.value - a.value)
}
