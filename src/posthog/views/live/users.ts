import { Logger } from '@nestjs/common'
import { dateRangeValues, POSTHOG_SOURCE_EXPR, tzDateRangeCondition } from './hogql-utils'
import { PosthogApiClient } from '../../posthog-api.client'

export interface PosthogUserRow {
  /** The person's most recent PostHog `distinct_id` — treat as opaque user pseudo-ID. */
  pseudoId: string
  /** Raw initial referring domain. Normalised downstream. May be empty. */
  source: string
  /** Time on site in the range: per-session first→last pageview spans, summed. */
  sessionSec: number
  /** ISO-8601 timestamp of the user's last pageview in the range. */
  lastSeen: string
  /**
   * ISO 3166-1 alpha-2 from `$geoip_country_code`. Empty when geoip
   * didn't resolve (private IPs, VPN scrubbers, etc.).
   */
  countryCode: string
  /** Display name from `$geoip_country_name`. Empty when not set. */
  countryName: string
  /** City name from `$geoip_city_name`. Empty when not set. */
  city: string
  /**
   * Distinct PostHog session count for this user in the range — count
   * of unique `$session_id` values. PostHog rotates session id every
   * 30 min of inactivity, so this is a reasonable "visits" proxy.
   */
  sessionCount: number
}

/**
 * Per-user aggregation of pageview activity in the given range.
 *
 * One row per person. "Session time" is the sum, over the person's
 * sessions in the window, of each session's first-to-last pageview span
 * (pageview-based, consistent with the rest of the Sources tab).
 *
 * Ordered by most-recent-activity first; capped at `limit` to keep the
 * request bounded.
 */
export async function fetchPosthogUsersList(
  client: PosthogApiClient,
  dateFrom: string,
  dateTo: string,
  limit: number,
  logger: Logger,
  tz: string = 'UTC',
): Promise<PosthogUserRow[]> {
  const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)))

  // One row per PERSON, not per distinct_id: PostHog gives the same human
  // a new distinct_id when they log in (anonymous → identified), and
  // `person_id` is the merged identity. Grouping by distinct_id listed
  // such people twice.
  //
  // Time on site is summed per session (inner query: one row per
  // person × `$session_id`), not first-to-last pageview across the whole
  // range — that made someone who visited on Monday and again on Friday
  // show four days on site. Pageviews without a session id add no time.
  //
  // The shown id is the person's most recent distinct_id (the identified
  // one once they've logged in); geo is from their most recent session.
  // `src` is the shared first-touch `POSTHOG_SOURCE_EXPR`, per-person
  // stable, so `any` just picks it. Parens around the range condition are
  // load-bearing — see fetchPosthogSourcesByBucket.
  const sessions =
    `SELECT person_id, ` +
    `ifNull(toString(properties.$session_id), '') AS sid, ` +
    `argMax(distinct_id, timestamp) AS did, ` +
    `any(${POSTHOG_SOURCE_EXPR}) AS src, ` +
    `min(timestamp) AS first_ts, ` +
    `max(timestamp) AS last_ts, ` +
    `any(properties.$geoip_country_code) AS country_code, ` +
    `any(properties.$geoip_country_name) AS country_name, ` +
    `any(properties.$geoip_city_name) AS city ` +
    `FROM events WHERE event = '$pageview' AND ${tzDateRangeCondition(tz)} ` +
    `GROUP BY person_id, sid`
  const hogql =
    `SELECT argMax(did, last_ts) AS pseudo_id, ` +
    `any(src) AS src, ` +
    `sum(if(sid = '', 0, dateDiff('second', first_ts, last_ts))) AS session_sec, ` +
    `max(last_ts) AS last_seen, ` +
    `argMax(country_code, last_ts) AS country_code, ` +
    `argMax(country_name, last_ts) AS country_name, ` +
    `argMax(city, last_ts) AS city, ` +
    `countIf(sid != '') AS session_count ` +
    `FROM (${sessions}) ` +
    `GROUP BY person_id ORDER BY last_seen DESC LIMIT ${safeLimit}`

  try {
    const json = (await client.queryHogql(hogql, dateRangeValues(dateFrom, dateTo))) as {
      results?: [
        string,
        string | null,
        number | string,
        string,
        string | null,
        string | null,
        string | null,
        number | string,
      ][]
    }

    const rows: PosthogUserRow[] = []
    for (const r of json.results ?? []) {
      const [pseudoId, src, sessionSec, lastSeen, countryCode, countryName, city, sessionCount] = r
      rows.push({
        pseudoId: String(pseudoId ?? ''),
        source: src ?? '',
        sessionSec: Number(sessionSec) || 0,
        lastSeen: String(lastSeen ?? ''),
        countryCode: countryCode ? String(countryCode).toUpperCase() : '',
        countryName: countryName ? String(countryName) : '',
        city: city ? String(city) : '',
        sessionCount: Number(sessionCount) || 0,
      })
    }
    return rows
  } catch (err) {
    logger.error(`PostHog users query failed: ${String(err)}`)
    // Rethrown: an empty result must not stand in for a failed query —
    // callers decide (and record connection health).
    throw err
  }
}
