import type { GoogleAnalyticsOAuthService } from '../../google-analytics/connection/oauth'
import {
  GoogleAnalyticsDataClient,
  type BucketGranularity,
} from '../../google-analytics/google-analytics-data.client'

/** GA access token + selected property (throws `needs_setup` when none is selected). */
export async function gaClientFor(
  gaOAuthService: GoogleAnalyticsOAuthService,
  connectionId: string,
) {
  const token = await gaOAuthService.ensureFreshToken(connectionId)
  const propertyId = await gaOAuthService.getPropertyId(connectionId)
  return { client: new GoogleAnalyticsDataClient(token, connectionId), propertyId }
}

/** GA `sessions` per bucket (keyed by GA's `bucketKey`). */
export async function fetchGaSessionsByBucket(
  gaOAuthService: GoogleAnalyticsOAuthService,
  connectionId: string,
  dateFrom: string,
  dateTo: string,
  gran: BucketGranularity,
): Promise<Map<string, number>> {
  const token = await gaOAuthService.ensureFreshToken(connectionId)
  const propertyId = await gaOAuthService.getPropertyId(connectionId)
  const rows = await new GoogleAnalyticsDataClient(token, connectionId).fetchMetricByBucket(
    propertyId,
    'sessions',
    dateFrom,
    dateTo,
    gran,
  )
  return new Map(rows.map(r => [r.bucketKey, r.value]))
}
