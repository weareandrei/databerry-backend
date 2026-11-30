import type { BucketGranularity } from '../../google-analytics/google-analytics-data.client'
import { fetchPosthogVisitorsTotal } from '../../posthog/views/live/sources'
import type { OverviewProviderStatus, TrafficProvider } from '../overview-types'
import { callProvider, callTraffic, type OverviewDeps } from '../provider-call'
import { fetchGaSessionsByBucket, gaClientFor } from './ga-traffic'
import { fetchPosthogSessionsByBucket, requirePosthog } from './posthog-traffic'

/** Sessions per bucket from the traffic provider — used for
 *  conversion_rate's denominator. GA returns `sessions` directly;
 *  PostHog gives us per-source counts that we sum. */
export async function fetchSessionsByBucket(
  deps: OverviewDeps,
  provider: TrafficProvider,
  dateFrom: string,
  dateTo: string,
  gran: BucketGranularity,
  tz: string,
): Promise<Map<string, number>> {
  if (provider.type === 'google_analytics') {
    return fetchGaSessionsByBucket(
      deps.gaOAuthService,
      provider.connectionId,
      dateFrom,
      dateTo,
      gran,
    )
  }
  return fetchPosthogSessionsByBucket(
    deps.posthogCredentialsService,
    provider.connectionId,
    dateFrom,
    dateTo,
    gran,
    tz,
    deps.logger,
  )
}

/**
 * Range-wide deduped unique-visitor count for the chart's headline
 * total (see the note at the `fetchChart` call site). Routes to the
 * active traffic provider. Returns `null` on a missing provider or
 * any upstream error so the caller falls back to the per-bucket sum
 * rather than wrongly showing "Total: 0" under populated bars.
 */
export async function fetchVisitorsTotal(
  deps: OverviewDeps,
  provider: TrafficProvider | null,
  dateFrom: string,
  dateTo: string,
  tz: string,
  ctx?: { trafficStatus: OverviewProviderStatus | null },
): Promise<number | null> {
  if (!provider) return null
  const work = async (): Promise<number> => {
    if (provider.type === 'google_analytics') {
      const { client, propertyId } = await gaClientFor(deps.gaOAuthService, provider.connectionId)
      return client.fetchVisitorsTotal(propertyId, dateFrom, dateTo)
    }
    const client = await requirePosthog(deps.posthogCredentialsService, provider.connectionId)
    return fetchPosthogVisitorsTotal(client, dateFrom, dateTo, deps.logger, tz)
  }
  const res = ctx
    ? await callTraffic(deps, ctx, provider.connectionId, work)
    : await callProvider(deps, provider.connectionId, work)
  return res.ok ? res.value : null
}
