import type { BucketGranularity } from '../../google-analytics/google-analytics-data.client'
import { dateStrInTz, gaDateHourKeyInTz, localMidnightUtc, phHourlyKeyInTz } from '../../common/tz'
import type { Bucket, OverviewMode } from '../overview-types'

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

function fmtHourLabel(h: number): string {
  const suffix = h < 12 ? 'am' : 'pm'
  const hour12 = h === 0 ? 12 : h > 12 ? h - 12 : h
  return `${hour12}${suffix}`
}

const DAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTH_LABELS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/**
 * Build the fixed bucket grid for the requested period, in `tz`.
 *
 * Daily mode anchors at *local* midnight (`tz`) so the 24 hourly buckets
 * cover the user's day, not UTC's day. Weekly/monthly modes still iterate
 * UTC days — see plan note: shift across midnight for extreme tz offsets is
 * a known follow-up.
 */
export function buildBuckets(
  mode: OverviewMode,
  dateFrom: string,
  dateTo: string,
  tz: string = 'UTC',
): Bucket[] {
  const buckets: Bucket[] = []

  if (mode === 'daily') {
    // 24 hourly buckets on dateFrom, each one hour wide, anchored at the
    // user-local midnight in `tz`. We add `h * 3600 * 1000` rather than
    // `setUTCHours(h)` because DST transitions inside the day would skew an
    // hour-of-day setter; epoch-ms math is unambiguous.
    const startUtc = localMidnightUtc(dateFrom, tz)
    for (let h = 0; h < 24; h++) {
      const bs = new Date(startUtc.getTime() + h * 3600_000)
      const be = new Date(bs.getTime() + 3600_000)
      buckets.push({
        // h here is the *user-local* hour (0..23) by construction, since bs
        // is N hours past local midnight in tz. fmtHourLabel(h) is correct.
        label: fmtHourLabel(h),
        start: bs,
        end: be,
        gaKey: gaDateHourKeyInTz(bs, tz),
        phHourlyKey: phHourlyKeyInTz(bs, tz),
        phDailyKey: dateStrInTz(bs, tz),
        unix: Math.floor(bs.getTime() / 1000),
      })
    }
    return buckets
  }

  // weekly / monthly — daily buckets from dateFrom through dateTo (UTC days).
  const start = new Date(dateFrom + 'T00:00:00Z')
  const end = new Date(dateTo + 'T00:00:00Z')
  const cursor = new Date(start)
  while (cursor <= end) {
    const bs = new Date(cursor)
    const be = new Date(cursor)
    be.setUTCDate(be.getUTCDate() + 1)
    const label =
      mode === 'weekly'
        ? DAY_LABELS[bs.getUTCDay()]
        : `${MONTH_LABELS[bs.getUTCMonth()]} ${bs.getUTCDate()}`
    buckets.push({
      label,
      start: bs,
      end: be,
      gaKey: `${bs.getUTCFullYear()}${pad2(bs.getUTCMonth() + 1)}${pad2(bs.getUTCDate())}`,
      phHourlyKey: '', // unused for daily mode
      phDailyKey: `${bs.getUTCFullYear()}-${pad2(bs.getUTCMonth() + 1)}-${pad2(bs.getUTCDate())}`,
      unix: Math.floor(bs.getTime() / 1000),
    })
    cursor.setUTCDate(cursor.getUTCDate() + 1)
  }
  return buckets
}

/**
 * Timezone to bucket Stripe revenue in so it lands on `buildBuckets`' grid:
 * the hourly (daily-mode) grid is anchored at the user's local midnight,
 * but the daily (weekly/monthly) grid still iterates UTC days — using the
 * user's tz there would key revenue to local midnights that match no
 * bucket. Switch daily to `tz` together with that grid.
 */
export function revenueTzForGrid(gran: BucketGranularity, tz: string): string {
  return gran === 'hourly' ? tz : 'UTC'
}

export function granularity(mode: OverviewMode): BucketGranularity {
  return mode === 'daily' ? 'hourly' : 'daily'
}
