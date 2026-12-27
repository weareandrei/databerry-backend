import type { Period } from '../../common/periods'
import { dateStrInTz } from '../../common/tz'
import {
  fetchPosthogEventCountByBucket,
  fetchPosthogSessionTimeByDay,
} from '../../posthog/views/live/sources'
import { minorUnits } from '../../stripe/views/currency'
import type { PeriodFetchContext, PrimaryMetric, SecondaryMetric } from '../overview-types'
import { callProvider, callTraffic, type OverviewDeps } from '../provider-call'
import { fetchProjectCharges, type ProjectCharges } from '../revenue/project-charges'
import { gaClientFor } from '../traffic/ga-traffic'
import { fetchConversionsByBucket, requirePosthog } from '../traffic/posthog-traffic'
import { fetchSessionsByBucket } from '../traffic/traffic-metrics'

/** Everything that can be worked out from days. Visitors can't: see `visitors-by-period.ts`. */
export type DailyMetric = Exclude<PrimaryMetric, 'visitors'> | NonNullable<SecondaryMetric>

/**
 * One metric per day, kept in parts: a count has only `sum`, a rate is
 * `sum / per`. Adding up the parts first makes a week's rate count every
 * session the same, which averaging seven daily rates would not.
 */
export interface DailyParts {
  kind: 'count' | 'rate'
  /** Multiplies the result: cents to dollars, a fraction to percent. */
  scale: number
  days: Map<string, { sum: number; per: number }>
  /** Revenue only. */
  currency?: string | null
}

/** A count is 0 without data; a rate is null when there was nothing to divide by. */
export function valueOfPeriod(parts: DailyParts, { from, to }: Period): number | null {
  let sum = 0
  let per = 0
  for (const [day, part] of parts.days) {
    if (day < from || day > to) continue
    sum += part.sum
    per += part.per
  }
  // Cents to dollars leaves 19954.000000000002 otherwise.
  if (parts.kind === 'count') return Math.round(sum * parts.scale * 1000) / 1000
  return per > 0 ? (sum / per) * parts.scale : null
}

/** GA writes days as `YYYYMMDD`. */
function dayKey(bucketKey: string): string {
  return /^\d{8}$/.test(bucketKey)
    ? `${bucketKey.slice(0, 4)}-${bucketKey.slice(4, 6)}-${bucketKey.slice(6)}`
    : bucketKey
}

function counts(rows: Iterable<readonly [string, number]>, scale = 1): DailyParts {
  const days: DailyParts['days'] = new Map()
  for (const [key, value] of rows) {
    const day = dayKey(key)
    days.set(day, { sum: (days.get(day)?.sum ?? 0) + value, per: 0 })
  }
  return { kind: 'count', scale, days }
}

function rates(rows: { day: string; sum: number; per: number }[], scale = 1): DailyParts {
  return {
    kind: 'rate',
    scale,
    days: new Map(rows.map(r => [dayKey(r.day), { sum: r.sum, per: r.per }])),
  }
}

/** Charges per local day, in major units. */
export function dailyRevenue(charges: ProjectCharges, tz: string): DailyParts {
  return {
    ...counts(
      charges.rows.map(r => [dateStrInTz(new Date(r.created), tz), r.amount] as const),
      1 / minorUnits(charges.currency),
    ),
    currency: charges.currency,
  }
}

/**
 * A metric per day over the range, in the user's timezone; null when its tool
 * isn't connected or failed. (GA reports in the property's own timezone.)
 */
export async function fetchDailyParts(
  deps: OverviewDeps,
  ctx: PeriodFetchContext,
  metric: DailyMetric,
  range: Period,
): Promise<DailyParts | null> {
  switch (metric) {
    case 'pageviews':
      return fetchPageviews(deps, ctx, range)
    case 'revenue':
      return fetchRevenue(deps, ctx, range)
    case 'conversions': {
      const conversions = await fetchConversions(deps, ctx, range)
      return conversions && counts(conversions)
    }
    case 'conversion_rate':
      return fetchConversionRate(deps, ctx, range)
    case 'bounce_rate':
    case 'avg_session_sec':
      return fetchSessionQuality(deps, ctx, metric, range)
  }
}

async function fetchPageviews(
  deps: OverviewDeps,
  ctx: PeriodFetchContext,
  { from, to }: Period,
): Promise<DailyParts | null> {
  const { provider } = ctx
  if (!provider) return null
  const res = await callTraffic(deps, ctx, provider.connectionId, async () => {
    if (provider.type === 'google_analytics') {
      const { client, propertyId } = await gaClientFor(deps.gaOAuthService, provider.connectionId)
      return client.fetchMetricByBucket(propertyId, 'screenPageViews', from, to, 'daily')
    }
    const client = await requirePosthog(deps.posthogCredentialsService, provider.connectionId)
    return fetchPosthogEventCountByBucket(
      client,
      '$pageview',
      from,
      to,
      'daily',
      deps.logger,
      ctx.tz,
    )
  })
  return res.ok ? counts(res.value.map(r => [r.bucketKey, r.value] as const)) : null
}

async function fetchRevenue(
  deps: OverviewDeps,
  ctx: PeriodFetchContext,
  { from, to }: Period,
): Promise<DailyParts | null> {
  try {
    const conns = await deps.scope.resolveProjectConnections(ctx.userId, ctx.projectId, 'revenue')
    const charges = await fetchProjectCharges(deps, conns, from, to, ctx.tz)
    // A partly loaded total would look like a complete one.
    return charges && !charges.failed ? dailyRevenue(charges, ctx.tz) : null
  } catch (err) {
    deps.logger.warn(`Stripe revenue fetch failed: ${String(err)}`)
    return null
  }
}

/** The project's conversion event per day. Not traffic, so it doesn't touch `trafficStatus`. */
async function fetchConversions(
  deps: OverviewDeps,
  ctx: PeriodFetchContext,
  { from, to }: Period,
): Promise<Map<string, number> | null> {
  const { conversionConnectionId, conversionEvent } = ctx.projectSettings
  if (!conversionConnectionId || !conversionEvent) return null
  const res = await callProvider(deps, conversionConnectionId, () =>
    fetchConversionsByBucket(
      deps.posthogCredentialsService,
      conversionConnectionId,
      conversionEvent,
      from,
      to,
      'daily',
      ctx.tz,
      deps.logger,
    ),
  )
  return res.ok ? res.value : null
}

/** Conversions per 100 sessions. */
async function fetchConversionRate(
  deps: OverviewDeps,
  ctx: PeriodFetchContext,
  range: Period,
): Promise<DailyParts | null> {
  const { provider, projectSettings } = ctx
  if (!provider || !projectSettings.conversionConnectionId || !projectSettings.conversionEvent) {
    return null
  }
  const [sessions, conversions] = await Promise.all([
    callTraffic(deps, ctx, provider.connectionId, () =>
      fetchSessionsByBucket(deps, provider, range.from, range.to, 'daily', ctx.tz),
    ),
    fetchConversions(deps, ctx, range),
  ])
  if (!sessions.ok || !conversions) return null
  const sessionsByDay = counts(sessions.value).days
  const days = new Set([...sessionsByDay.keys(), ...conversions.keys()])
  return rates(
    [...days].map(day => ({
      day,
      sum: conversions.get(day) ?? 0,
      per: sessionsByDay.get(day)?.sum ?? 0,
    })),
    100,
  )
}

/** Both are per session. There's no bounce rate from PostHog. */
async function fetchSessionQuality(
  deps: OverviewDeps,
  ctx: PeriodFetchContext,
  metric: 'bounce_rate' | 'avg_session_sec',
  { from, to }: Period,
): Promise<DailyParts | null> {
  const { provider } = ctx
  if (!provider || (provider.type === 'posthog' && metric === 'bounce_rate')) return null
  const res = await callTraffic(deps, ctx, provider.connectionId, async () => {
    if (provider.type === 'google_analytics') {
      const { client, propertyId } = await gaClientFor(deps.gaOAuthService, provider.connectionId)
      const name = metric === 'bounce_rate' ? 'bounceRate' : 'averageSessionDuration'
      const rows = await client.fetchMetricsByDay(propertyId, [name, 'sessions'], from, to)
      return rows.map(({ bucketKey, values: [average, sessions] }) => ({
        day: bucketKey,
        sum: average * sessions,
        per: sessions,
      }))
    }
    const client = await requirePosthog(deps.posthogCredentialsService, provider.connectionId)
    const rows = await fetchPosthogSessionTimeByDay(client, from, to, deps.logger, ctx.tz)
    return rows.map(r => ({ day: r.bucketKey, sum: r.seconds, per: r.sessions }))
  })
  return res.ok ? rates(res.value) : null
}
