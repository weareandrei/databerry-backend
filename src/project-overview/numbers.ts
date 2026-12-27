import { comparisonPeriod, periodsBetween, type ComparePeriod, type Period } from '../common/periods'
import { fetchDailyParts, valueOfPeriod } from './chart/metric-by-period'
import type {
  OverviewNumber,
  OverviewNumberMetric,
  OverviewNumbersResponse,
  PeriodFetchContext,
} from './overview-types'
import { healthFields, type OverviewDeps } from './provider-call'
import { fetchVisitorsByPeriod } from './traffic/visitors-by-period'

/**
 * Headline numbers for the range, next to as many days before it — the same
 * days of the period before when `period` says which one (`comparisonPeriod`).
 */
export async function fetchOverviewNumbers(
  deps: OverviewDeps,
  ctx: PeriodFetchContext,
  range: Period,
  metrics: readonly OverviewNumberMetric[],
  period?: ComparePeriod,
): Promise<OverviewNumbersResponse> {
  const before = comparisonPeriod(range, period)
  let revenueCurrency: string | null = null

  const fetchNumber = async (metric: OverviewNumberMetric): Promise<OverviewNumber | null> => {
    if (metric === 'visitors') {
      if (!ctx.provider) return null
      const visitors = await fetchVisitorsByPeriod(deps, ctx.provider, periodsBetween(before, range), ctx.tz, ctx)
      // Nobody at all means the tool wasn't counting yet.
      return visitors && { value: visitors[visitors.length - 1], previous: visitors[0] || null }
    }
    // One fetch over both stretches, so they can't disagree.
    const parts = await fetchDailyParts(deps, ctx, metric, { from: before.from, to: range.to })
    if (!parts) return null
    if (metric === 'revenue') revenueCurrency = parts.currency ?? null
    const previous = valueOfPeriod(parts, before)
    return {
      value: valueOfPeriod(parts, range) ?? 0,
      previous: metric === 'pageviews' ? previous || null : previous,
    }
  }

  const entries = await Promise.all(
    [...new Set(metrics)].map(async metric => [metric, await fetchNumber(metric)] as const),
  )
  return {
    numbers: Object.fromEntries(entries),
    previousFrom: before.from,
    previousTo: before.to,
    revenueCurrency,
    trafficProvider: ctx.provider?.type ?? null,
    ...(ctx.provider ? healthFields(ctx.provider, ctx.trafficStatus) : {}),
  }
}
