import type { Period } from '../../common/periods'
import {
  fetchPosthogVisitorsByDay,
  fetchPosthogVisitorsByPeriod,
} from '../../posthog/views/live/sources'
import type { OverviewProviderStatus, TrafficProvider } from '../overview-types'
import { callProvider, callTraffic, type OverviewDeps } from '../provider-call'
import { gaClientFor } from './ga-traffic'
import { requirePosthog } from './posthog-traffic'

/**
 * Distinct visitors of each period, in order; null when the tool failed.
 * `periods` must be sorted and follow on from each other. The same person
 * counts once per period, so the values don't add up to the range's total
 * (that's `fetchVisitorsTotal`).
 */
export async function fetchVisitorsByPeriod(
  deps: OverviewDeps,
  provider: TrafficProvider,
  periods: Period[],
  tz: string,
  ctx?: { trafficStatus: OverviewProviderStatus | null },
): Promise<number[] | null> {
  if (periods.length === 0) return []
  const from = periods[0].from
  const to = periods[periods.length - 1].to
  const onlyDays = periods.every(p => p.from === p.to)

  const work = async (): Promise<number[]> => {
    if (provider.type === 'google_analytics') {
      const { client, propertyId } = await gaClientFor(deps.gaOAuthService, provider.connectionId)
      if (!onlyDays) return client.fetchVisitorsByPeriod(propertyId, periods)
      const rows = await client.fetchMetricByBucket(propertyId, 'totalUsers', from, to, 'daily')
      const byDay = new Map(rows.map(r => [r.bucketKey, r.value]))
      return periods.map(p => byDay.get(p.from.replaceAll('-', '')) ?? 0)
    }
    const client = await requirePosthog(deps.posthogCredentialsService, provider.connectionId)
    if (!onlyDays) return fetchPosthogVisitorsByPeriod(client, periods, deps.logger, tz)
    const rows = await fetchPosthogVisitorsByDay(client, from, to, deps.logger, tz)
    const byDay = new Map(rows.map(r => [r.bucketKey, r.value]))
    return periods.map(p => byDay.get(p.from) ?? 0)
  }

  const res = ctx
    ? await callTraffic(deps, ctx, provider.connectionId, work)
    : await callProvider(deps, provider.connectionId, work)
  return res.ok ? res.value : null
}
