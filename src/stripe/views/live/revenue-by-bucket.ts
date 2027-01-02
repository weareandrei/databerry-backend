import type { StripeRepository } from '../../stripe.repository'
import {
  fetchAccountCharges,
  type ChargeRow,
} from '../storage-queries'
import { dateStrInTz, localMidnightUtc } from '../../../common/tz'

import type { BucketGranularity } from '../../../common/types'
export type { BucketGranularity }

export interface RevenueBuckets {
  /** Primary currency of the account (see `../currency.ts`); null when unknown. */
  currency: string | null
  buckets: { bucketUnix: number; value: number }[]
}

/**
 * Revenue (succeeded charges, in minor units of `currency`) for a Stripe
 * account, grouped into hourly or daily buckets aligned to `tz`:
 *   - range: [local midnight of dateFrom, local midnight after dateTo)
 *   - hourly: keyed by the unix second of `local midnight(dateFrom) + N h`
 *     (exact for half-hour-offset zones too)
 *   - daily:  keyed by the unix second of the charge's local midnight
 * With `tz = 'UTC'` this is the old UTC behaviour.
 *
 * Source of truth is Supabase (`stripe_charges` + optionally `stripe_line_items`).
 * Callers pass `productIds` to scope to a subset of products — empty array
 * means "all products" (default).
 */
export async function fetchStripeRevenueByBucketFromStorage(
  stripeRepo: StripeRepository,
  stripeAccountId: string,
  dateFrom: string,
  dateTo: string,
  granularity: BucketGranularity,
  productIds: string[] = [],
  tz: string = 'UTC',
): Promise<RevenueBuckets> {
  const { rows, currency } = await fetchAccountCharges(
    stripeRepo,
    stripeAccountId,
    dateFrom,
    dateTo,
    productIds,
    tz,
  )
  return { currency, buckets: bucketRows(rows, granularity, dateFrom, tz) }
}

/** Sums charges per hour (from `dateFrom`'s midnight) or per local day. */
export function bucketRows(
  rows: ChargeRow[],
  granularity: BucketGranularity,
  dateFrom: string,
  tz: string,
): { bucketUnix: number; value: number }[] {
  const startMs = localMidnightUtc(dateFrom, tz).getTime()
  const map = new Map<number, number>()
  for (const r of rows) {
    const t = new Date(r.created)
    const keyMs =
      granularity === 'hourly'
        ? startMs + Math.floor((t.getTime() - startMs) / 3_600_000) * 3_600_000
        : localMidnightUtc(dateStrInTz(t, tz), tz).getTime()
    const key = Math.floor(keyMs / 1000)
    map.set(key, (map.get(key) ?? 0) + r.amount)
  }
  return Array.from(map.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([bucketUnix, value]) => ({ bucketUnix, value }))
}
