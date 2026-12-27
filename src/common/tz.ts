/**
 * Timezone helpers for chart bucketing.
 *
 * The overview chart used to be UTC end-to-end: backend bucketed by UTC hour,
 * labels were UTC hours, the "Now" line on the frontend was UTC. For a user
 * not on UTC, the chart looked like it was in someone else's timezone — the
 * "Now" line lagged behind their wall clock and ingested events appeared in
 * "future" hours. We now thread the user's IANA timezone (e.g.
 * `Europe/Moscow`, `America/Los_Angeles`) from the frontend through to the
 * SQL aggregation so the chart matches what the user actually expects.
 *
 * Node ≥ 18 ships `Intl.DateTimeFormat` with full IANA tz support, so no
 * library is needed.
 */

export interface ZonedFields {
  year: number
  month: number // 1-12
  day: number // 1-31
  hour: number // 0-23
}

/**
 * Sanitize an IANA timezone string for safe injection into a HogQL/SQL
 * string literal. IANA names use only `[A-Za-z0-9_/+-]`; anything else
 * (quotes, spaces, control chars) is treated as injection and falls back
 * to UTC.
 *
 * Returns `'UTC'` for `undefined`, `null`, or any non-matching input —
 * the entire codebase treats `'UTC'` as the safe default.
 */
export function safeTzLiteral(tz: string | undefined | null): string {
  return typeof tz === 'string' && /^[A-Za-z0-9_/+-]+$/.test(tz) ? tz : 'UTC'
}

const formatters = new Map<string, Intl.DateTimeFormat>()

/**
 * One formatter per zone, kept: making one costs far more than using it, and
 * a year of charges is read a row at a time.
 */
function formatterFor(tz: string): Intl.DateTimeFormat {
  let fmt = formatters.get(tz)
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    })
    formatters.set(tz, fmt)
  }
  return fmt
}

/**
 * Decompose a UTC `Date` into year/month/day/hour as observed in `tz`.
 * Returns hour=0 for midnight (we normalize Intl's "24" edge case).
 */
export function fieldsInTz(date: Date, tz: string): ZonedFields {
  const parts = formatterFor(tz).formatToParts(date)
  const get = (t: Intl.DateTimeFormatPartTypes) =>
    parseInt(parts.find(p => p.type === t)!.value, 10)
  let hour = get('hour')
  if (hour === 24) hour = 0 // some locales render midnight as "24"
  return { year: get('year'), month: get('month'), day: get('day'), hour }
}

/** The wall clock in `tz` at `ms`, read back as if it were UTC — minutes included. */
function wallClockMs(ms: number, tz: string): number {
  const parts = formatterFor(tz).formatToParts(new Date(ms))
  const get = (t: Intl.DateTimeFormatPartTypes) =>
    parseInt(parts.find(p => p.type === t)!.value, 10)
  return Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'))
}

/**
 * The UTC instant of `YYYY-MM-DD HH:00` on the wall clock in `tz`.
 *
 * The offset is tried as it is a day before, at and a day after the moment,
 * and the one that reads back as the asked-for time wins. Reading it only
 * once, at UTC midnight, was an hour out on DST days east of UTC (Sydney,
 * Auckland), and minutes were dropped, so India's midnight came out as
 * 00:30. An hour that happens twice (clocks go back) starts at the first
 * one; an hour that's skipped (clocks go forward) starts when the clocks
 * jump, so it lasts no time.
 */
export function localTimeUtc(yyyymmdd: string, hour: number, tz: string): Date {
  const [y, m, d] = yyyymmdd.split('-').map(n => parseInt(n, 10))
  const wall = Date.UTC(y, m - 1, d, hour)
  const candidates = [wall - 86_400_000, wall, wall + 86_400_000].map(
    at => wall - (wallClockMs(at, tz) - at),
  )
  const exact = candidates.filter(t => wallClockMs(t, tz) === wall)
  return new Date(exact.length > 0 ? Math.min(...exact) : Math.max(...candidates))
}

const midnights = new Map<string, number>()

/**
 * The UTC instant of `YYYY-MM-DD 00:00` in `tz` — see `localTimeUtc`. Kept
 * once worked out: revenue asks for it once per charge, and a year can
 * hold 100k of them on a few hundred days.
 */
export function localMidnightUtc(yyyymmdd: string, tz: string): Date {
  const key = `${tz}|${yyyymmdd}`
  let ms = midnights.get(key)
  if (ms === undefined) {
    ms = localTimeUtc(yyyymmdd, 0, tz).getTime()
    // Plenty for every day of a few years in the zones in use.
    if (midnights.size >= 20_000) midnights.clear()
    midnights.set(key, ms)
  }
  return new Date(ms)
}

/** "YYYY-MM-DD" of `date` as observed in `tz`. */
export function dateStrInTz(date: Date, tz: string): string {
  const f = fieldsInTz(date, tz)
  return `${f.year}-${pad2(f.month)}-${pad2(f.day)}`
}

/** "YYYYMMDDHH" of `date` as observed in `tz` (matches GA `dateHour`). */
export function gaDateHourKeyInTz(date: Date, tz: string): string {
  const f = fieldsInTz(date, tz)
  return `${f.year}${pad2(f.month)}${pad2(f.day)}${pad2(f.hour)}`
}

/** "YYYY-MM-DDTHH:00:00" of `date` as observed in `tz` (matches PostHog
 *  `toStartOfHour(toTimeZone(timestamp, tz))` output — `toStartOfHour` is
 *  single-arg in HogQL, so we apply the timezone via `toTimeZone` first.
 *  The returned DateTime renders no tz suffix and uses ISO-style `T`
 *  separator, which this key generator mirrors verbatim. */
export function phHourlyKeyInTz(date: Date, tz: string): string {
  const f = fieldsInTz(date, tz)
  return `${f.year}-${pad2(f.month)}-${pad2(f.day)}T${pad2(f.hour)}:00:00`
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

/**
 * For a single-day hourly chart (24 candidate buckets), how many of
 * those buckets should we actually render?
 *
 *   - 24 for any date the user considers in the past.
 *   - `(currentLocalHour + 1)` for the date the user considers
 *     "today" in `tz` — so an event at 11pm local doesn't get clipped
 *     just because UTC hasn't crossed midnight yet.
 *
 * The old hand-rolled `new Date().getUTCHours() + 1` silently cut off
 * the trailing hours of the day for any user not in UTC. Concretely:
 * a user in Europe/Bucharest at 23:40 local (= 20:40 UTC) saw the
 * chart end at "8pm" and lost any events between 9pm-midnight; if
 * the event source bucketed by local hour (PostHog with `toTimeZone`,
 * for example) the right-hand bars simply vanished.
 *
 * `now` is parameterised for testability — production calls leave it
 * defaulted to "wall clock at the moment of the request".
 */
export function hourlyBucketCount(
  /** "YYYY-MM-DD" of the day being rendered (in the user's tz). */
  dateStr: string,
  tz: string,
  now: Date = new Date(),
): number {
  const todayInTz = dateStrInTz(now, tz)
  if (dateStr !== todayInTz) return 24
  return fieldsInTz(now, tz).hour + 1
}

/**
 * Hour-of-day (0..23) of `date` as observed in `tz`. Thin convenience
 * wrapper around `fieldsInTz` for the common "bucket this UTC
 * timestamp by user-local hour" pattern in chart builders.
 */
export function hourInTz(date: Date, tz: string): number {
  return fieldsInTz(date, tz).hour
}

/**
 * `safeTzLiteral` plus a real IANA check: returns `tz` only if
 * `Intl.DateTimeFormat` accepts it, else `'UTC'`. Use this before doing
 * date math in a tz that came from a request or the DB (`safeTzLiteral`
 * alone lets through well-formed but unknown names like `Foo/Bar`, which
 * make `Intl` throw).
 */
export function validTzOrUtc(tz: string | undefined | null): string {
  const safe = safeTzLiteral(tz)
  if (safe === 'UTC') return safe
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: safe })
    return safe
  } catch {
    return 'UTC'
  }
}

/**
 * Today's calendar date ("YYYY-MM-DD") as seen in `tz` — the user's "today",
 * not UTC's. Invalid / missing tz falls back to UTC.
 */
export function todayInTz(tz: string | undefined | null, now: Date = new Date()): string {
  return dateStrInTz(now, validTzOrUtc(tz))
}

/** `YYYY-MM-DD` shifted by `days` (calendar arithmetic, no tz involved). */
export function addDaysToDateStr(yyyymmdd: string, days: number): string {
  const [y, m, d] = yyyymmdd.split('-').map(n => parseInt(n, 10))
  const next = new Date(Date.UTC(y, m - 1, d + days))
  return `${next.getUTCFullYear()}-${pad2(next.getUTCMonth() + 1)}-${pad2(next.getUTCDate())}`
}

/** Strict `YYYY-MM-DD` that is also a real calendar date. */
export function isDateStr(s: unknown): s is string {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false
  const [y, m, d] = s.split('-').map(n => parseInt(n, 10))
  const dt = new Date(Date.UTC(y, m - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
}
