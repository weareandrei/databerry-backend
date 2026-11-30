import type { Logger } from '@nestjs/common'
import type { BucketGranularity } from '../../google-analytics/google-analytics-data.client'
import {
  getPosthogCredentials,
  PosthogCredentialsService,
} from '../../posthog/connection/credentials'
import { PosthogApiClient } from '../../posthog/posthog-api.client'
import {
  fetchPosthogSourcesByBucket,
  fetchPosthogEventCountByBucket,
} from '../../posthog/views/live/sources'

/** PostHog credentials, or throw (a missing credential row is a broken connection, not "no data"). */
export async function requirePosthog(
  posthogCredentialsService: PosthogCredentialsService,
  connectionId: string,
) {
  const ph = await getPosthogCredentials(connectionId, posthogCredentialsService)
  if (!ph) throw new Error('PostHog credentials not found for this connection')
  return new PosthogApiClient(ph)
}

/** PostHog sessions per bucket — per-source counts summed per bucket. */
export async function fetchPosthogSessionsByBucket(
  posthogCredentialsService: PosthogCredentialsService,
  connectionId: string,
  dateFrom: string,
  dateTo: string,
  gran: BucketGranularity,
  tz: string,
  logger: Logger,
): Promise<Map<string, number>> {
  const client = await requirePosthog(posthogCredentialsService, connectionId)
  const rows = await fetchPosthogSourcesByBucket(client, dateFrom, dateTo, gran, logger, tz)
  const out = new Map<string, number>()
  for (const r of rows) out.set(r.bucketKey, (out.get(r.bucketKey) ?? 0) + r.value)
  return out
}

/** Conversions per bucket from the configured PostHog connection. */
export async function fetchConversionsByBucket(
  posthogCredentialsService: PosthogCredentialsService,
  connectionId: string,
  eventName: string,
  dateFrom: string,
  dateTo: string,
  gran: BucketGranularity,
  tz: string,
  logger: Logger,
): Promise<Map<string, number>> {
  const client = await requirePosthog(posthogCredentialsService, connectionId)
  const rows = await fetchPosthogEventCountByBucket(
    client,
    eventName,
    dateFrom,
    dateTo,
    gran,
    logger,
    tz,
  )
  return new Map(rows.map(r => [r.bucketKey, r.value]))
}
