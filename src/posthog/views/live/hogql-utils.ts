/**
 * Tiny utilities for safely composing HogQL strings.
 *
 * PostHog's HogQL is a subset of ClickHouse SQL with a few quirks
 * (single-arg `toDate`, `toTimeZone` is the canonical name, etc.).
 *
 * User-controlled values (event names, paths, dates) go in the query's
 * `values` map and are referenced as `{placeholder}` — see
 * `PosthogApiClient.queryHogql` and `posthog/QUERYING.md`. The only thing
 * still interpolated is the timezone (`toTimeZone` needs a constant), and
 * that is reduced to `[A-Za-z0-9_/+-]` by `safeTzLiteral` first. The
 * escape helpers below remain for the rare place a placeholder can't be
 * used.
 */

import { safeTzLiteral } from '../../../common/tz'

/**
 * Safety net for queries that must return many grouped rows. PostHog
 * applies a default LIMIT of 100 to any query without one (silently
 * dropping the rest), so every GROUP BY needs an explicit LIMIT; this is
 * the ceiling for queries whose natural size is "buckets × series".
 */
export const HOGQL_MAX_GROUP_ROWS = 10000

/**
 * The most rows PostHog returns for one HogQL query (its own ceiling; a
 * bigger LIMIT is cut to this). For the one query whose size grows with
 * traffic — sources × buckets — where 10,000 is reached by a busy project
 * over a long range (365 days × 30 referrers).
 */
export const HOGQL_MAX_ROWS = 50000

/**
 * Validate a date literal. Dates must be strict `YYYY-MM-DD` — anything
 * else throws (callers validate at the controller via
 * `buildViewFetchContext`, so this only fires on a programming error).
 * Prefer passing dates as `{placeholders}`; this is for the places that
 * can't.
 */
export function escapeDateLiteral(s: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    throw new Error(`Invalid date literal for HogQL: ${JSON.stringify(s).slice(0, 40)}`)
  }
  return s
}

/**
 * Escape the body of a single-quoted HogQL string literal. Backslash is
 * escaped FIRST (otherwise `\'` in the input would become `\\'`, i.e. an
 * escaped backslash followed by a closing quote), then `'`. Prefer
 * `{placeholders}`; this is for the places that can't.
 *
 * `O'Brien` → `O\'Brien`, `a\` → `a\\`
 */
export function escapeStringLiteral(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
}

/**
 * `(toDate(toTimeZone(timestamp, tz)) BETWEEN toDate({dateFrom}) AND
 * toDate({dateTo}))` — the bounded local-day range every events query
 * uses. Pass `dateRangeValues(from, to)` in the query's `values`.
 *
 * The parens are load-bearing: HogQL binds AND tighter than BETWEEN, so
 * without them `event = X AND toDate(…) BETWEEN …` parses as
 * `(event = X AND toDate(…)) BETWEEN …` and fails on a type mismatch.
 */
export function tzDateRangeCondition(tz: string, column: string = 'timestamp'): string {
  return `(${tzDateBucket(tz, column)} BETWEEN toDate({dateFrom}) AND toDate({dateTo}))`
}

/**
 * Longest range an events query may scan. Every events query must be
 * time-bounded (see QUERYING.md); this caps how wide a caller — the chat
 * tools in particular, where the model picks the range — can make it.
 */
export const HOGQL_MAX_RANGE_DAYS = 731

/**
 * `values` for `tzDateRangeCondition` — validated `YYYY-MM-DD` strings,
 * at most `HOGQL_MAX_RANGE_DAYS` apart. Throws otherwise.
 */
export function dateRangeValues(dateFrom: string, dateTo: string): { dateFrom: string; dateTo: string } {
  const from = escapeDateLiteral(dateFrom)
  const to = escapeDateLiteral(dateTo)
  const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000
  if (days > HOGQL_MAX_RANGE_DAYS) {
    throw new Error(`Date range too long for a PostHog query (max ${HOGQL_MAX_RANGE_DAYS} days)`)
  }
  return { dateFrom: from, dateTo: to }
}

/**
 * `toTimeZone(timestamp, '<tz>')` expression — the canonical way to
 * shift the `events.timestamp` column into a user-local clock before
 * any date/time truncation (`toDate`, `toStartOfHour`, `toMonday`).
 *
 * Two HogQL gotchas this hides:
 *   - `toDate` is single-arg in HogQL (the 2-arg ClickHouse form
 *     `toDate(ts, 'tz')` is rejected) — wrap with `toTimeZone` first,
 *     truncate second.
 *   - The function is `toTimeZone` (capital Z); `toTimezone` is
 *     rejected with "Unsupported function call".
 *
 * `tz` is sanitized via `safeTzLiteral` — non-IANA inputs collapse to
 * `'UTC'`, so injection bait can't ride through here.
 */
export function tzWrappedTimestamp(tz: string, column: string = 'timestamp'): string {
  const tzLit = safeTzLiteral(tz)
  return `toTimeZone(${column}, '${tzLit}')`
}

/**
 * `toDate(toTimeZone(timestamp, '<tz>'))` — day bucket in the user's tz.
 * Use this anywhere you previously had `toDate(timestamp)` and want
 * day-of-month boundaries to align with the user's wall clock.
 */
export function tzDateBucket(tz: string, column: string = 'timestamp'): string {
  return `toDate(${tzWrappedTimestamp(tz, column)})`
}

/**
 * Canonical first-touch traffic-source expression — the SINGLE source of
 * truth for how every PostHog surface attributes a visit to a source.
 * Used by the overview chart's stacked bars + the Sources panel
 * (`sources.ts`) and the per-user list (`users.ts`), so they can never
 * drift apart on what counts as e.g. Product Hunt vs "direct".
 *
 * Precedence (first non-empty wins):
 *   1. `?ref=<x>` from the LANDING URL — explicit campaign tag used by
 *      directories / launch platforms (Product Hunt sends
 *      `?ref=producthunt`; many others use `?ref=`). PostHog does NOT
 *      auto-capture `ref` into a property — it only captures `utm_*`,
 *      gclid, fbclid, … — but the full landing URL is preserved in
 *      `$initial_current_url`, so we pull `ref` back out of it with
 *      `extractURLParameter`. This is RETROACTIVE: a visit that landed on
 *      `…/?ref=producthunt` with no HTTP referrer was previously bucketed
 *      as "direct"; reading the ref from the stored URL re-attributes it
 *      to its real source with no data loss.
 *   2. `utm_source` — the standard campaign param (PostHog captures this
 *      natively as `$initial_utm_source`).
 *   3. `$initial_referring_domain` — first-touch HTTP referrer; the
 *      previous sole signal, still the fallback for untagged referrals.
 *
 * Property path: `$initial_*` are PERSON properties. HogQL exposes them
 * as `person.properties.$initial_*` (persons-on-events). We still
 * coalesce the legacy `properties.$initial_*` path — some PostHog
 * projects / query modes surface them there, and keeping both means
 * PH `ref=` recovery works without breaking projects that already
 * attributed google/reddit via the event-properties path.
 *
 * `nullIf(x, '')` turns empties into NULL so `coalesce` skips them — an
 * untagged visit falls straight through to the referrer and behaves
 * exactly as before (no regression for existing sources).
 *
 * Callers that GROUP BY a per-user/per-session key wrap this in an
 * aggregate, e.g. `any(${POSTHOG_SOURCE_EXPR})`.
 */
export const POSTHOG_SOURCE_EXPR =
  `coalesce(` +
  `nullIf(extractURLParameter(person.properties.$initial_current_url, 'ref'), ''), ` +
  `nullIf(extractURLParameter(properties.$initial_current_url, 'ref'), ''), ` +
  `nullIf(person.properties.$initial_utm_source, ''), ` +
  `nullIf(properties.$initial_utm_source, ''), ` +
  `nullIf(person.properties.$initial_referring_domain, ''), ` +
  `properties.$initial_referring_domain)`
