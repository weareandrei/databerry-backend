import { Logger } from '@nestjs/common'
import {
  dateRangeValues,
  HOGQL_MAX_GROUP_ROWS,
  HOGQL_MAX_ROWS,
  POSTHOG_SOURCE_EXPR,
  tzDateBucket,
  tzDateRangeCondition,
  tzWrappedTimestamp,
} from './hogql-utils'
import { PosthogApiClient } from '../../posthog-api.client'

import type { BucketGranularity } from '../../../common/types'
export type { BucketGranularity }

/**
 * Which number a traffic query counts. THE distinction this codebase
 * conflated for months:
 *   - 'visitors'  → unique PEOPLE (`count(DISTINCT person_id)` —
 *     person_id is the merged identity, so pre/post-identify events
 *     from the same human count once)
 *   - 'pageviews' → raw `$pageview` EVENT count (one person opening
 *     five pages = 5)
 * Callers MUST pick explicitly; the default preserves the legacy
 * behaviour (event counts).
 */
export type TrafficMetric = 'visitors' | 'pageviews'

const AGG_EXPR: Record<TrafficMetric, string> = {
  visitors: 'count(DISTINCT person_id)',
  pageviews: 'count()',
}

export interface SourceBucketRow {
  bucketKey: string
  source: string
  value: number
}

/**
 * Canonicalize a HogQL bucket value to the EXACT shapes the
 * project-overview matcher expects:
 *   - daily  → "YYYY-MM-DD" (passes through untouched)
 *   - hourly → "YYYY-MM-DDTHH:00:00" (matches `phHourlyKeyInTz`)
 *
 * Needed because PostHog's serialization of DateTime results is not
 * stable across response shapes: hourly buckets have been observed
 * as "YYYY-MM-DD HH:00:00" (space separator) and as ISO-8601 WITH a
 * timezone suffix ("…T14:00:00+02:00"). Either variant misses the
 * matcher's key index, which zeroed every bar of the daily (hourly)
 * chart while non-bucketed totals still showed — the classic
 * "I see a total but no chart" bug. Unifying the separator and
 * slicing to seconds makes all variants converge on the matcher
 * key.
 */
function normalizeBucketKey(raw: unknown): string {
  const s = String(raw)
  if (s.length <= 10) return s // date-only — already canonical
  return s.replace(' ', 'T').slice(0, 19)
}

/**
 * Hour-bucket expression in `tz`. HogQL's `toStartOfHour` is single-arg
 * only — and `toDate` and `toTimeZone` have their own quirks documented
 * in `hogql-utils.ts`. We convert `timestamp` to the target zone first,
 * then truncate. The returned DateTime serializes to the same wall-clock
 * string the caller expects — `phHourlyKeyInTz` produces matching keys.
 */
function hourBucketExpr(tz: string): string {
  return `toStartOfHour(${tzWrappedTimestamp(tz)})`
}

/**
 * Posthog sources-by-bucket (via HogQL).
 * bucketKey format (post-normalization): "YYYY-MM-DDTHH:00:00" for
 * hourly (matching `phHourlyKeyInTz`), "YYYY-MM-DD" for daily, both
 * rendered in `tz`. We can't pass `tz` as a second arg to
 * `toStartOfHour`/`toDate` (HogQL is 1-arg only) — instead we wrap with
 * `toTimeZone(timestamp, tz)` and truncate. Default `tz='UTC'` preserves the
 * legacy shape (toTimeZone(ts, 'UTC') is a no-op for a UTC-stored column).
 */
export async function fetchPosthogSourcesByBucket(
  client: PosthogApiClient,
  dateFrom: string,
  dateTo: string,
  granularity: BucketGranularity,
  logger: Logger,
  tz: string = 'UTC',
  metric: TrafficMetric = 'pageviews',
): Promise<SourceBucketRow[]> {
  const timeExpr = granularity === 'hourly' ? hourBucketExpr(tz) : tzDateBucket(tz)

  // `src` uses the shared first-touch attribution expression
  // (`POSTHOG_SOURCE_EXPR`: ref → utm_source → referring_domain) so this
  // panel/chart and the per-user list stay in lockstep. See its docstring
  // in hogql-utils.ts for the precedence + the retroactive-recovery note.
  //
  // Parens around the BETWEEN are load-bearing: HogQL's parser binds the
  // surrounding AND tighter than BETWEEN, so without them the query reads
  // as `(event = '$pageview' AND toDate(timestamp)) BETWEEN x AND y`, which
  // tries to AND a string with a Date and bombs out with
  // "Illegal type (Date) of 2 argument of function and".
  //
  // The BETWEEN bound also runs in `tz` (via the toTimeZone wrap inside
  // `tzDateBucket`) so a "today" range maps to the user's local day, not UTC.
  //
  // Size: buckets × distinct sources — a busy project over a long range
  // passes 10,000 (365 days × 30 referrers), so this one asks for PostHog's
  // own maximum. PostHog would silently cap it at 100 rows without a
  // LIMIT; ordering newest bucket first (then biggest source) means that if the ceiling is ever hit, what's dropped
  // is the oldest buckets' long tail — never the newest bars.
  const hogql = `SELECT ${timeExpr} AS bucket, ${POSTHOG_SOURCE_EXPR} AS src, ${AGG_EXPR[metric]} AS n FROM events WHERE event = '$pageview' AND ${tzDateRangeCondition(tz)} GROUP BY bucket, src ORDER BY bucket DESC, n DESC LIMIT ${HOGQL_MAX_ROWS}`

  try {
    const json = (await client.queryHogql(hogql, dateRangeValues(dateFrom, dateTo))) as {
      results?: [unknown, string | null, number][]
    }
    if ((json.results?.length ?? 0) >= HOGQL_MAX_ROWS) {
      // Oldest buckets were cut — say so in the logs rather than guess.
      logger.warn(`PostHog sources query hit ${HOGQL_MAX_ROWS} rows; oldest buckets are incomplete`)
    }
    const rows: SourceBucketRow[] = []
    for (const [bucket, src, count] of json.results ?? []) {
      rows.push({
        bucketKey: normalizeBucketKey(bucket),
        source: src ?? '',
        value: Number(count) || 0,
      })
    }
    // Callers expect chronological order (the query returns newest first).
    return rows.reverse()
  } catch (err) {
    logger.error(`PostHog sources query failed: ${String(err)}`)
    // Rethrown: an empty result must not stand in for a failed query —
    // callers decide (and record connection health).
    throw err
  }
}

/**
 * Unique visitors per first-touch source over the WHOLE range — the
 * Sources panel. One `count(DISTINCT person_id)` per source, no time
 * buckets: adding up per-day unique counts (what the panel used to do with
 * `fetchPosthogSourcesByBucket`) counts someone who came on five days five
 * times, so the panel's numbers ran above the chart's headline total. It
 * also hit the 10,000-row ceiling on a busy project (days × sources) and
 * silently dropped the oldest days. One row per source here; sources past
 * `limit` are the long tail.
 */
export async function fetchPosthogSourcesTotals(
  client: PosthogApiClient,
  dateFrom: string,
  dateTo: string,
  logger: Logger,
  tz: string = 'UTC',
  limit: number = 1000,
): Promise<{ source: string; value: number }[]> {
  const safeLimit = Math.max(1, Math.min(HOGQL_MAX_GROUP_ROWS, Math.floor(limit)))
  const hogql = `SELECT ${POSTHOG_SOURCE_EXPR} AS src, count(DISTINCT person_id) AS n FROM events WHERE event = '$pageview' AND ${tzDateRangeCondition(tz)} GROUP BY src ORDER BY n DESC LIMIT ${safeLimit}`

  try {
    const json = (await client.queryHogql(hogql, dateRangeValues(dateFrom, dateTo))) as {
      results?: [string | null, number | string][]
    }
    return (json.results ?? []).map(([src, n]) => ({ source: src ?? '', value: Number(n) || 0 }))
  } catch (err) {
    logger.error(`PostHog sources-totals query failed: ${String(err)}`)
    throw err
  }
}

/**
 * Range-wide UNIQUE visitor count — a single `count(DISTINCT person_id)`
 * over the whole [from, to] window, with NO time bucketing.
 *
 * Why this exists separately from the bucketed query: unique counts
 * DON'T SUM. Summing the per-hour distinct-person counts (what the
 * chart's bars hold in daily mode) double-counts anyone who visited in
 * more than one hour — so a returning visitor inflates the headline
 * total above the true number of people (and can even push it above
 * the pageview count, which looks impossible). This query dedupes once
 * across the entire range, so it matches PostHog's own "unique
 * visitors" and reconciles with the (also-deduped) sources panel.
 *
 * Same `$pageview` scope, same tz-aware BETWEEN bound, same first-touch
 * window as `fetchPosthogSourcesByBucket` so the two stay comparable.
 */
export async function fetchPosthogVisitorsTotal(
  client: PosthogApiClient,
  dateFrom: string,
  dateTo: string,
  logger: Logger,
  tz: string = 'UTC',
): Promise<number> {
  const hogql = `SELECT count(DISTINCT person_id) FROM events WHERE event = '$pageview' AND ${tzDateRangeCondition(tz)}`

  try {
    const json = (await client.queryHogql(hogql, dateRangeValues(dateFrom, dateTo))) as {
      results?: [number][]
    }
    return Number(json.results?.[0]?.[0]) || 0
  } catch (err) {
    logger.error(`PostHog visitors-total query failed: ${String(err)}`)
    // Rethrown: an empty result must not stand in for a failed query —
    // callers decide (and record connection health).
    throw err
  }
}

/**
 * Distinct visitors of each period, in order. `periods` must be sorted and
 * follow on from each other. Someone who came on three days of a week counts
 * once in that week, which adding up days can't give.
 */
export async function fetchPosthogVisitorsByPeriod(
  client: PosthogApiClient,
  periods: { from: string; to: string }[],
  logger: Logger,
  tz: string = 'UTC',
): Promise<number[]> {
  if (periods.length === 0) return []
  const range = dateRangeValues(periods[0].from, periods[periods.length - 1].to)
  const day = tzDateBucket(tz)
  // The first period that ends on or after the day; the last is the default.
  const ends: Record<string, string> = {}
  const branches = periods.slice(0, -1).map((p, i) => {
    ends[`end${i}`] = p.to
    return `${day} <= toDate({end${i}}), ${i}, `
  })
  const bucket = branches.length ? `multiIf(${branches.join('')}${periods.length - 1})` : '0'
  const hogql = `SELECT ${bucket} AS bucket, count(DISTINCT person_id) FROM events WHERE event = '$pageview' AND ${tzDateRangeCondition(tz)} GROUP BY bucket ORDER BY bucket LIMIT ${HOGQL_MAX_GROUP_ROWS}`

  try {
    const json = (await client.queryHogql(hogql, { ...ends, ...range })) as {
      results?: [number | string, number][]
    }
    const out = new Array<number>(periods.length).fill(0)
    for (const [index, count] of json.results ?? []) {
      if (Number(index) in out) out[Number(index)] = Number(count) || 0
    }
    return out
  } catch (err) {
    logger.error(`PostHog visitors-by-period query failed: ${String(err)}`)
    throw err
  }
}

/** Distinct visitors per day, keyed `YYYY-MM-DD` in `tz`. */
export async function fetchPosthogVisitorsByDay(
  client: PosthogApiClient,
  dateFrom: string,
  dateTo: string,
  logger: Logger,
  tz: string = 'UTC',
): Promise<{ bucketKey: string; value: number }[]> {
  const hogql = `SELECT ${tzDateBucket(tz)} AS bucket, count(DISTINCT person_id) FROM events WHERE event = '$pageview' AND ${tzDateRangeCondition(tz)} GROUP BY bucket ORDER BY bucket DESC LIMIT ${HOGQL_MAX_GROUP_ROWS}`

  try {
    const json = (await client.queryHogql(hogql, dateRangeValues(dateFrom, dateTo))) as {
      results?: [unknown, number][]
    }
    return (json.results ?? []).map(([bucket, count]) => ({
      bucketKey: normalizeBucketKey(bucket),
      value: Number(count) || 0,
    }))
  } catch (err) {
    logger.error(`PostHog visitors-by-day query failed: ${String(err)}`)
    throw err
  }
}

/**
 * Sessions per day and the seconds they lasted together. A session runs from
 * its first to its last pageview (the same rule as the Users tab) and counts
 * on the day it started.
 */
export async function fetchPosthogSessionTimeByDay(
  client: PosthogApiClient,
  dateFrom: string,
  dateTo: string,
  logger: Logger,
  tz: string = 'UTC',
): Promise<{ bucketKey: string; sessions: number; seconds: number }[]> {
  const sessions =
    `SELECT ifNull(toString(properties.$session_id), '') AS sid, ` +
    `min(timestamp) AS first_ts, max(timestamp) AS last_ts ` +
    `FROM events WHERE event = '$pageview' AND ${tzDateRangeCondition(tz)} GROUP BY sid`
  const hogql =
    `SELECT ${tzDateBucket(tz, 'first_ts')} AS bucket, count() AS sessions, ` +
    `sum(dateDiff('second', first_ts, last_ts)) AS seconds ` +
    `FROM (${sessions}) WHERE sid != '' ` +
    `GROUP BY bucket ORDER BY bucket DESC LIMIT ${HOGQL_MAX_GROUP_ROWS}`

  try {
    const json = (await client.queryHogql(hogql, dateRangeValues(dateFrom, dateTo))) as {
      results?: [unknown, number, number][]
    }
    return (json.results ?? []).map(([bucket, count, seconds]) => ({
      bucketKey: normalizeBucketKey(bucket),
      sessions: Number(count) || 0,
      seconds: Number(seconds) || 0,
    }))
  } catch (err) {
    logger.error(`PostHog session-time query failed: ${String(err)}`)
    throw err
  }
}

/**
 * Sessions per bucket — distinct `$session_id` values among `$pageview`
 * events. The denominator for conversion rate, matching GA's `sessions`
 * metric. (Summing pageviews here, as this once did, made PostHog
 * conversion rates several times lower than the real figure.)
 *
 * A session that crosses a bucket boundary counts in both buckets, the
 * same way GA attributes sessions per day.
 */
export async function fetchPosthogSessionCountByBucket(
  client: PosthogApiClient,
  dateFrom: string,
  dateTo: string,
  granularity: BucketGranularity,
  logger: Logger,
  tz: string = 'UTC',
): Promise<{ bucketKey: string; value: number }[]> {
  const timeExpr = granularity === 'hourly' ? hourBucketExpr(tz) : tzDateBucket(tz)
  const hogql = `SELECT ${timeExpr} AS bucket, count(DISTINCT properties.$session_id) FROM events WHERE event = '$pageview' AND ${tzDateRangeCondition(tz)} GROUP BY bucket ORDER BY bucket DESC LIMIT ${HOGQL_MAX_GROUP_ROWS}`

  try {
    const json = (await client.queryHogql(hogql, dateRangeValues(dateFrom, dateTo))) as {
      results?: [unknown, number][]
    }
    return (json.results ?? [])
      .map(([bucket, count]) => ({
        bucketKey: normalizeBucketKey(bucket),
        value: Number(count) || 0,
      }))
      .reverse()
  } catch (err) {
    logger.error(`PostHog sessions query failed: ${String(err)}`)
    throw err
  }
}

/**
 * Count of a given event per bucket (no source split). Used for conversions.
 * `tz` controls the timezone in which buckets are emitted (default UTC).
 */
export async function fetchPosthogEventCountByBucket(
  client: PosthogApiClient,
  eventName: string,
  dateFrom: string,
  dateTo: string,
  granularity: BucketGranularity,
  logger: Logger,
  tz: string = 'UTC',
): Promise<{ bucketKey: string; value: number }[]> {
  const timeExpr = granularity === 'hourly' ? hourBucketExpr(tz) : tzDateBucket(tz)

  // One row per bucket — more than PostHog's default 100-row cap for any
  // range over ~100 days, so LIMIT explicitly, newest first (truncation can
  // only ever drop the oldest buckets), and re-sort chronologically below.
  // `{eventName}` is a placeholder: the value travels in `values`.
  const hogql = `SELECT ${timeExpr} AS bucket, count() FROM events WHERE event = {eventName} AND ${tzDateRangeCondition(tz)} GROUP BY bucket ORDER BY bucket DESC LIMIT ${HOGQL_MAX_GROUP_ROWS}`

  try {
    const json = (await client.queryHogql(hogql, {
      eventName,
      ...dateRangeValues(dateFrom, dateTo),
    })) as { results?: [unknown, number][] }
    return (json.results ?? [])
      .map(([bucket, count]) => ({
        bucketKey: normalizeBucketKey(bucket),
        value: Number(count) || 0,
      }))
      .reverse()
  } catch (err) {
    logger.error(`PostHog event-count query failed: ${String(err)}`)
    // Rethrown: an empty result must not stand in for a failed query —
    // callers decide (and record connection health).
    throw err
  }
}

/**
 * Event names defined in the project (up to 1,000, across pages) — used by
 * the Settings conversion-event dropdown and the chat tools. One page of 200
 * used to be all we read, so a big project's sign-up event could be missing.
 */
export async function listPosthogEventNames(
  client: PosthogApiClient,
  logger: Logger,
): Promise<string[]> {
  try {
    const json = await client.getAllEventDefinitions()
    if (json.truncated) logger.warn(`PostHog has more than ${json.results.length} event definitions — list cut there`)
    return json.results.map(r => r.name)
  } catch (err) {
    logger.warn(`PostHog event definitions fetch error: ${String(err)}`)
    // Rethrown: an empty result must not stand in for a failed query —
    // callers decide (and record connection health).
    throw err
  }
}
