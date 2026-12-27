import type { BucketGranularity } from '../../google-analytics/google-analytics-data.client'
import { addDaysToDateStr, localMidnightUtc, localTimeUtc } from '../../common/tz'
import { DAY_LABELS, MONTH_LABELS } from '../../common/periods'
import type { Bucket, OverviewMode } from '../overview-types'

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

function fmtHourLabel(h: number): string {
  const suffix = h < 12 ? 'am' : 'pm'
  const hour12 = h === 0 ? 12 : h > 12 ? h - 12 : h
  return `${hour12}${suffix}`
}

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
    // 24 columns, one per hour on the user's wall clock. Each runs from that
    // hour to the next one in `tz`, and its keys are written from the hour
    // itself: on a DST day counting 24 hours on from midnight put every bar
    // after the clock change under the wrong label (and dropped 11pm, or
    // showed the next day's midnight, as the day had 25 or 23 hours).
    // GA and PostHog key an hour that happens twice once, so it's one
    // two-hour column; an hour the clocks skip is an empty one.
    const ymd = dateFrom.replaceAll('-', '')
    const starts = Array.from({ length: 24 }, (_, h) => localTimeUtc(dateFrom, h, tz))
    starts.push(localMidnightUtc(addDaysToDateStr(dateFrom, 1), tz))
    for (let h = 0; h < 24; h++) {
      buckets.push({
        label: fmtHourLabel(h),
        start: starts[h],
        end: starts[h + 1],
        gaKey: `${ymd}${pad2(h)}`,
        phHourlyKey: `${dateFrom}T${pad2(h)}:00:00`,
        phDailyKey: dateFrom,
        unix: Math.floor(starts[h].getTime() / 1000),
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
