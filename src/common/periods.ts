import type { DayBucketSize } from './types'
import { addDaysToDateStr, todayInTz } from './tz'

/*
 * Days, weeks and months as plain `YYYY-MM-DD` dates in the user's timezone:
 * the columns of a chart asked for with `bucketSize`. The frontend cuts some
 * series itself with the same rules (frontend/utils/buckets.ts), so grid and
 * labels have to stay the same on both sides.
 */

export const DAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
export const MONTH_LABELS = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
]

/** Both ends included. */
export interface Period {
  from: string
  to: string
}

export interface PeriodBucket extends Period {
  label: string
  /** Today is in it, so it isn't over: today itself, this week or this month. */
  partial: boolean
  /** Starts after today: nothing to count yet. */
  future: boolean
}

export function daysInPeriod({ from, to }: Period): number {
  return Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1
}

/** The same number of days right before. */
export function previousPeriod(period: Period): Period {
  return {
    from: addDaysToDateStr(period.from, -daysInPeriod(period)),
    to: addDaysToDateStr(period.from, -1),
  }
}

/** The calendar period a range is picked as: `?period=`. */
export const COMPARE_PERIODS = ['day', 'week', 'month', 'year'] as const
export type ComparePeriod = (typeof COMPARE_PERIODS)[number]

/** The same day of the month `months` away, or that month's last day. */
function shiftMonthsClamped(date: string, months: number): string {
  const [year, month, day] = date.split('-').map(Number)
  const first = new Date(Date.UTC(year, month - 1 + months, 1))
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate()
  first.setUTCDate(Math.min(day, last))
  return first.toISOString().slice(0, 10)
}

/**
 * What a range's numbers are compared with ("+20% vs before"). Always as
 * many days, so a period that's only part-way through isn't set against a
 * whole one.
 *
 * Without `period`, the days right before. With the calendar period the
 * range was picked as, the same days of the period before: this week so far
 * (Mon–Wed) against Mon–Wed of last week, December so far against November
 * 1–23, this year so far against the same days last year. Days right before
 * would set a Monday–Wednesday against a Friday–Sunday, and every quiet
 * weekend would read as a jump. When the period before is too short to hold
 * as many days (all of March against February), it's the days right before.
 *
 * The result can end days before the range starts: read both with
 * `periodsBetween`, not as two periods that follow on.
 */
export function comparisonPeriod(range: Period, period?: ComparePeriod): Period {
  const before = previousPeriod(range)
  if (!period || period === 'day') return before
  const from =
    period === 'week'
      ? addDaysToDateStr(range.from, -7)
      : shiftMonthsClamped(range.from, period === 'month' ? -1 : -12)
  const to = addDaysToDateStr(from, daysInPeriod(range) - 1)
  return to < range.from ? { from, to } : before
}

/**
 * `before` and `range`, with the days between them as a period of their own
 * when there are any: the fetchers that read several periods in one go put
 * every day in one of them, so a gap would be added to the range.
 * The first and last of the result are `before` and `range`.
 */
export function periodsBetween(before: Period, range: Period): Period[] {
  const gapFrom = addDaysToDateStr(before.to, 1)
  return gapFrom < range.from
    ? [before, { from: gapFrom, to: addDaysToDateStr(range.from, -1) }, range]
    : [before, range]
}

function shortDate(date: string): string {
  return `${MONTH_LABELS[Number(date.slice(5, 7)) - 1]} ${Number(date.slice(8))}`
}

function bucketLabel(size: DayBucketSize, { from, to }: Period, rangeDays: number): string {
  if (size === 'month') return MONTH_LABELS[Number(from.slice(5, 7)) - 1]
  if (size === 'week' && from !== to) {
    const sameMonth = from.slice(0, 7) === to.slice(0, 7)
    return `${shortDate(from)}–${sameMonth ? Number(to.slice(8)) : shortDate(to)}`
  }
  // Weekdays repeat after a week.
  return size === 'day' && rangeDays <= 7
    ? DAY_LABELS[new Date(`${from}T00:00:00Z`).getUTCDay()]
    : shortDate(from)
}

function endOfMonth(date: string): string {
  const [year, month] = date.split('-').map(Number)
  return new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10)
}

/**
 * Split the range into days, weeks or calendar months, oldest first.
 *
 * Built back from the last day, so that only the first column can be cut
 * short: a half week at the end would look like a crash. The column today
 * is in is `partial`; columns after today are `future` (a whole week, month
 * or year is asked for, not only what has happened of it).
 */
export function buildPeriodBuckets(
  size: DayBucketSize,
  range: Period,
  tz: string,
  now: Date = new Date(),
): PeriodBucket[] {
  const rangeDays = daysInPeriod(range)
  const today = todayInTz(tz, now)
  const buckets: PeriodBucket[] = []
  for (let to = range.to; to >= range.from; ) {
    const start =
      size === 'day' ? to : size === 'week' ? addDaysToDateStr(to, -6) : `${to.slice(0, 7)}-01`
    const bucket = { from: start < range.from ? range.from : start, to }
    buckets.unshift({
      ...bucket,
      label: bucketLabel(size, bucket, rangeDays),
      partial:
        bucket.from <= today &&
        today <= to &&
        // A range that ends today cuts its last week or month short: still running.
        (size === 'day' || to > today || (size === 'month' && endOfMonth(to) > to)),
      future: bucket.from > today,
    })
    to = addDaysToDateStr(bucket.from, -1)
  }
  return buckets
}
