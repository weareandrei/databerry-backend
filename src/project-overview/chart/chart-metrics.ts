import {
  fetchPosthogSourcesByBucket,
  fetchPosthogEventCountByBucket,
} from '../../posthog/views/live/sources'
import type { RevenueBuckets } from '../../stripe/views/live/revenue-by-bucket'
import { minorUnits } from '../../stripe/views/currency'
import type {
  Bucket,
  BucketSourceMap,
  ChartFetchContext,
  PrimaryMetric,
  SecondaryMetric,
} from '../overview-types'
import { callProvider, callTraffic, type OverviewDeps } from '../provider-call'
import { gaClientFor } from '../traffic/ga-traffic'
import { fetchConversionsByBucket, requirePosthog } from '../traffic/posthog-traffic'
import { fetchSessionsByBucket } from '../traffic/traffic-metrics'
import { fetchStripeRevenueForProject } from '../revenue/stripe-revenue'
import { revenueTzForGrid } from './buckets'
import { assignFlatRows, assignSourceRows } from './chart-assembly'

/**
 * Revenue per column, in major units of its own currency (a yen is not a
 * hundredth of anything). Each amount goes to the column whose time span
 * holds it, rather than the one starting at exactly that second: on a DST
 * day Stripe's hours and the wall-clock columns don't start together.
 */
export function revenuePerBucket(
  buckets: Pick<Bucket, 'start' | 'end'>[],
  { currency, buckets: amounts }: RevenueBuckets,
): number[] {
  const divisor = minorUnits(currency)
  const out = buckets.map(() => 0)
  for (const a of amounts) {
    const ms = a.bucketUnix * 1000
    const i = buckets.findIndex(b => b.start.getTime() <= ms && ms < b.end.getTime())
    if (i >= 0) out[i] += a.value / divisor
  }
  return out
}

/**
 * Visitors / pageviews / conversions / revenue → fill the per-bucket
 * `total` and `sources` accumulators. Returns `unavailable: true`
 * when the required connection is missing or the upstream fetch
 * threw (we degrade rather than failing the whole chart — the
 * secondary metric should still render).
 */
export async function accumulatePrimaryMetric(
  deps: OverviewDeps,
  ctx: ChartFetchContext,
  primaryMetric: PrimaryMetric,
  byBucketTotal: number[],
  byBucketSources: BucketSourceMap[],
): Promise<{ unavailable: boolean }> {
  const { provider, projectSettings, dateFrom, dateTo, gran, tz, buckets } = ctx

  if (primaryMetric === 'visitors' || primaryMetric === 'pageviews') {
    if (!provider) return { unavailable: true }
    if (provider.type === 'google_analytics') {
      const res = await callTraffic(deps, ctx, provider.connectionId, async () => {
        const { client, propertyId } = await gaClientFor(deps.gaOAuthService, provider.connectionId)
        if (primaryMetric === 'visitors') {
          const rows = await client.fetchSourcesByBucket(propertyId, dateFrom, dateTo, gran)
          return () => assignSourceRows(buckets, byBucketTotal, byBucketSources, rows)
        }
        const rows = await client.fetchMetricByBucket(
          propertyId,
          'screenPageViews',
          dateFrom,
          dateTo,
          gran,
        )
        return () => assignFlatRows(buckets, byBucketTotal, byBucketSources, rows, 'Total')
      })
      if (!res.ok) return { unavailable: true }
      res.value()
      return { unavailable: false }
    }
    // PostHog — the metric decides the aggregation: 'visitors'
    // counts DISTINCT people, 'pageviews' counts raw $pageview
    // events. These used to be the same query (count()), which is
    // why the chart's "Visitors" never matched PostHog's own
    // unique-visitor numbers.
    const res = await callTraffic(deps, ctx, provider.connectionId, async () =>
      fetchPosthogSourcesByBucket(
        await requirePosthog(deps.posthogCredentialsService, provider.connectionId),
        dateFrom,
        dateTo,
        gran,
        deps.logger,
        tz,
        primaryMetric === 'visitors' ? 'visitors' : 'pageviews',
      ),
    )
    if (!res.ok) return { unavailable: true }
    assignSourceRows(buckets, byBucketTotal, byBucketSources, res.value, 'posthog')
    return { unavailable: false }
  }

  if (primaryMetric === 'conversions') {
    if (!projectSettings.conversionConnectionId || !projectSettings.conversionEvent) {
      return { unavailable: true }
    }
    const conversionConnectionId = projectSettings.conversionConnectionId
    const conversionEvent = projectSettings.conversionEvent
    // Not the traffic provider, so it doesn't feed `providerStatus` —
    // but its health is still recorded on its own connection.
    const res = await callProvider(deps, conversionConnectionId, async () =>
      fetchPosthogEventCountByBucket(
        await requirePosthog(deps.posthogCredentialsService, conversionConnectionId),
        conversionEvent,
        dateFrom,
        dateTo,
        gran,
        deps.logger,
        tz,
      ),
    )
    if (!res.ok) return { unavailable: true }
    assignFlatRows(buckets, byBucketTotal, byBucketSources, res.value, 'Conversions')
    return { unavailable: false }
  }

  // revenue — Stripe charges aggregated per bucket. The unique
  // wrinkle vs. visitors/conversions is the cents-to-dollars
  // conversion and the synthetic "Revenue" source row.
  try {
    const revenue = await fetchStripeRevenueForProject(
      deps,
      ctx.userId,
      ctx.projectId,
      dateFrom,
      dateTo,
      gran,
      revenueTzForGrid(gran, tz),
    )
    const perBucket = revenuePerBucket(buckets, revenue)
    for (let i = 0; i < buckets.length; i++) {
      const dollars = perBucket[i]
      if (dollars > 0) {
        byBucketTotal[i] += dollars
        byBucketSources[i].set('revenue', { label: 'Revenue', color: '#635bff', value: dollars })
      }
    }
    return { unavailable: false }
  } catch (err) {
    deps.logger.warn(`Stripe revenue fetch failed: ${String(err)}`)
    return { unavailable: true }
  }
}

/**
 * Secondary line series — revenue / bounce / avg-session / conversion-rate.
 * Fills `bySecondary` (one entry per bucket, `null` when there's no data
 * for that bucket) and returns the aggregate total for the period.
 */
export async function accumulateSecondaryMetric(
  deps: OverviewDeps,
  ctx: ChartFetchContext,
  secondaryMetric: SecondaryMetric,
  bySecondary: (number | null)[],
): Promise<{ unavailable: boolean; total: number | null }> {
  if (secondaryMetric == null) return { unavailable: false, total: null }
  const { provider, projectSettings, dateFrom, dateTo, gran, tz, buckets } = ctx

  if (secondaryMetric === 'revenue') {
    try {
      const revenue = await fetchStripeRevenueForProject(
        deps,
        ctx.userId,
        ctx.projectId,
        dateFrom,
        dateTo,
        gran,
        revenueTzForGrid(gran, tz),
      )
      const perBucket = revenuePerBucket(buckets, revenue)
      let sum = 0
      for (let i = 0; i < buckets.length; i++) {
        const dollars = perBucket[i]
        bySecondary[i] = dollars
        sum += dollars
      }
      return { unavailable: false, total: sum }
    } catch {
      return { unavailable: true, total: null }
    }
  }

  if (secondaryMetric === 'bounce_rate' || secondaryMetric === 'avg_session_sec') {
    if (provider?.type !== 'google_analytics') return { unavailable: true, total: null }
    const metric = secondaryMetric === 'bounce_rate' ? 'bounceRate' : 'averageSessionDuration'
    const res = await callTraffic(deps, ctx, provider.connectionId, async () => {
      const { client, propertyId } = await gaClientFor(deps.gaOAuthService, provider.connectionId)
      return client.fetchMetricByBucket(propertyId, metric, dateFrom, dateTo, gran)
    })
    if (!res.ok) return { unavailable: true, total: null }
    const byKey = new Map(res.value.map(r => [r.bucketKey, r.value]))
    let count = 0
    let sum = 0
    for (let i = 0; i < buckets.length; i++) {
      const v = byKey.get(buckets[i].gaKey) ?? null
      bySecondary[i] = v
      if (v != null) {
        sum += v
        count++
      }
    }
    return { unavailable: false, total: count > 0 ? sum / count : null }
  }

  // conversion_rate — needs both the traffic provider (denominator =
  // sessions) and the conversion-event PostHog connection (numerator =
  // event count).
  if (!provider || !projectSettings.conversionConnectionId || !projectSettings.conversionEvent) {
    return { unavailable: true, total: null }
  }
  const conversionConnectionId = projectSettings.conversionConnectionId
  const conversionEvent = projectSettings.conversionEvent
  const sessions = await callTraffic(deps, ctx, provider.connectionId, () =>
    fetchSessionsByBucket(deps, provider, dateFrom, dateTo, gran, tz),
  )
  if (!sessions.ok) return { unavailable: true, total: null }
  const conversions = await callProvider(deps, conversionConnectionId, () =>
    fetchConversionsByBucket(
      deps.posthogCredentialsService,
      conversionConnectionId,
      conversionEvent,
      dateFrom,
      dateTo,
      gran,
      tz,
      deps.logger,
    ),
  )
  if (!conversions.ok) return { unavailable: true, total: null }
  const sessionsByKey = sessions.value
  const conversionsByKey = conversions.value
  let totalConv = 0
  let totalSess = 0
  for (let i = 0; i < buckets.length; i++) {
    const b = buckets[i]
    const sessKey =
      provider.type === 'google_analytics' ? b.gaKey : gran === 'hourly' ? b.phHourlyKey : b.phDailyKey
    const convKey = gran === 'hourly' ? b.phHourlyKey : b.phDailyKey
    const sess = sessionsByKey.get(sessKey) ?? 0
    const conv = conversionsByKey.get(convKey) ?? 0
    totalConv += conv
    totalSess += sess
    bySecondary[i] = sess > 0 ? (conv / sess) * 100 : null
  }
  return { unavailable: false, total: totalSess > 0 ? (totalConv / totalSess) * 100 : null }
}
