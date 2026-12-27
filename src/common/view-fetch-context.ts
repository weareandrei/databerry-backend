import { BadRequestException } from '@nestjs/common'
import { isDateStr, todayInTz, validTzOrUtc } from './tz'

/** Longest range a widget may ask for — PostHog's own cap (`HOGQL_MAX_RANGE_DAYS`). */
export const MAX_VIEW_RANGE_DAYS = 731

/**
 * Shared preamble for every per-integration `fetchLiveValue` (Stripe,
 * PostHog, Calendly, GA). Each one used to inline the same recipe:
 *
 *   const todayStr = new Date().toISOString().split('T')[0]
 *   const from = dateFrom ?? todayStr
 *   const to = dateTo ?? from
 *   const isSingleDay = from === to
 *
 * Plus a tz sanitisation pass. Centralised here so "what does today
 * mean" / "what's the safe tz" / "is this a valid date" decisions live in
 * one file. Cheap struct, no allocation cost worth talking about.
 */

export interface ViewFetchContext {
  /** YYYY-MM-DD, a calendar date in `tz`. Inclusive lower bound. */
  from: string
  /** YYYY-MM-DD, a calendar date in `tz`. Inclusive upper bound. */
  to: string
  /** True when the range is a single calendar day. Used to decide
   *  whether to upsert the value into `views_values` for caching — we
   *  only cache single-day reads because the table is keyed by day. */
  isSingleDay: boolean
  /** IANA timezone, validated via `validTzOrUtc`. Always a valid
   *  identifier (or `'UTC'` when the input is missing/malformed). */
  tz: string
}

/**
 * Build a `ViewFetchContext` from optional caller inputs. `dateFrom`
 * and `dateTo` come straight from the controller's query string;
 * `tz` from `?tz=` (or null).
 *
 * Defaults:
 *   - `from`: today in `tz` (the user's today, not UTC's)
 *   - `to`:   `from` (single-day fetch)
 *   - `tz`:   `'UTC'` (when omitted or malformed)
 *
 * Dates must be strict `YYYY-MM-DD` (and real dates): they end up in
 * provider queries, so anything else is rejected with a 400 here rather
 * than escaped downstream. A reversed range or one longer than
 * `MAX_VIEW_RANGE_DAYS` is a 400 too (it used to read as an empty widget,
 * or a 500 from PostHog's own cap).
 */
export function buildViewFetchContext(
  dateFrom?: string,
  dateTo?: string,
  tz?: string | null,
): ViewFetchContext {
  const safeTz = validTzOrUtc(tz)
  if (dateFrom !== undefined && !isDateStr(dateFrom)) {
    throw new BadRequestException('dateFrom must be YYYY-MM-DD')
  }
  if (dateTo !== undefined && !isDateStr(dateTo)) {
    throw new BadRequestException('dateTo must be YYYY-MM-DD')
  }
  // Only when both are given: a lone `dateTo` (retention) may sit before today.
  if (dateFrom !== undefined && dateTo !== undefined) {
    if (dateFrom > dateTo) throw new BadRequestException('dateFrom must not be after dateTo')
    const days = (Date.parse(`${dateTo}T00:00:00Z`) - Date.parse(`${dateFrom}T00:00:00Z`)) / 86_400_000 + 1
    if (days > MAX_VIEW_RANGE_DAYS) {
      throw new BadRequestException(`The range can't be longer than ${MAX_VIEW_RANGE_DAYS} days`)
    }
  }
  const from = dateFrom ?? todayInTz(safeTz)
  const to = dateTo ?? from
  return {
    from,
    to,
    isSingleDay: from === to,
    tz: safeTz,
  }
}
