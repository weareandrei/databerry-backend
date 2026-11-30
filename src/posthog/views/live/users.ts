import { Logger } from '@nestjs/common'
import { dateRangeValues, POSTHOG_SOURCE_EXPR, tzDateRangeCondition } from './hogql-utils'
import { PosthogApiClient } from '../../posthog-api.client'

export interface PosthogUserRow {
  /** PostHog `distinct_id` — treat as opaque user pseudo-ID. */
  pseudoId: string
  /** Raw initial referring domain. Normalised downstream. May be empty. */
  source: string
  /** Active-time span for this user inside the range (min→max pageview). */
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
 * We approximate "session time" as the span (max - min timestamp) within the
 * selected window. PostHog's native session model spans whatever event types
 * you configure it to; using the pageview span keeps the numbers consistent
 * with the rest of the Sources tab (both come from `$pageview`).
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

  // Parens around BETWEEN are load-bearing — see fetchPosthogSourcesByBucket
  // for the precedence-bug story. `tzDateBucket` handles the `toDate` +
  // `toTimeZone` chain HogQL needs (toDate is single-arg in HogQL).
  // Per-user aggregates added in May 2026 for the standalone
  // `posthog_users` view: geoip (country code/name + city) and a
  // distinct-`$session_id` count. `any(...)` for the geoip fields
  // because they're denormalised per-event and we just want a
  // representative value per user.
  //
  // `src` wraps the shared `POSTHOG_SOURCE_EXPR` (ref → utm_source →
  // referring_domain) in `any(...)` so each user's source matches how
  // the overview chart + Sources panel attribute the same visit — a
  // Product Hunt visitor reads "ProductHunt" here too, not "direct".
  // The wrapped expression is per-user-stable (all `$initial_*`), so
  // `any` just picks that stable value.
  const hogql = `SELECT distinct_id, any(${POSTHOG_SOURCE_EXPR}) AS src, dateDiff('second', min(timestamp), max(timestamp)) AS session_sec, max(timestamp) AS last_seen, any(properties.$geoip_country_code) AS country_code, any(properties.$geoip_country_name) AS country_name, any(properties.$geoip_city_name) AS city, count(distinct properties.$session_id) AS session_count FROM events WHERE event = '$pageview' AND ${tzDateRangeCondition(tz)} GROUP BY distinct_id ORDER BY last_seen DESC LIMIT ${safeLimit}`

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
