import { Logger } from '@nestjs/common'
import {
  dateRangeValues,
  tzDateRangeCondition,
  tzWrappedTimestamp,
} from './hogql-utils'
import { PosthogApiClient } from '../../posthog-api.client'

export interface FunnelStepConfig {
  /** Event name as it appears in PostHog. Comes from the picker, which is
   *  in turn populated from PostHog's `/event_definitions/` endpoint — so
   *  the value is constrained at source. We still escape single quotes
   *  defensively (matches the rest of the PostHog HogQL helpers). */
  eventName: string
}

export interface FunnelStepRow {
  /** Step label = the event name. The frontend may rename it, but the
   *  backend always echoes the source event so the row stays auditable. */
  name: string
  /** Distinct users who reached this step (cumulative — anyone who hit
   *  step N also hit steps 1..N-1 within the conversion window). */
  count: number
  /** % of step-1 users who reached this step. 1.0 for step 1, monotonic
   *  non-increasing thereafter. */
  conversionFromStart: number
  /** % of users who progressed from the previous step. 1.0 for step 1,
   *  always between 0 and 1 elsewhere. */
  conversionFromPrev: number
}

/**
 * Build the HogQL for a funnel using ClickHouse's `windowFunnel` aggregate.
 *
 * `windowFunnel(window)(timestamp, cond1, cond2, ...)` returns the deepest
 * step a user (here: `person_id`) hit *in order* within `window` seconds.
 * Wrapping it in `SELECT step, count() ... GROUP BY step` gives us a
 * histogram of "users who got to step N (and stopped there)". We cumulate
 * those counts in JS afterwards so step N = users who reached *at least* N.
 *
 * The `person_id` group key matches the existing PostHog-views convention —
 * `distinct_id` aliases through `person_id` once people are identified, and
 * Posthog's UI does the same.
 *
 * Two HogQL/ClickHouse quirks force the casts below:
 *   1. PostHog's `events.timestamp` is `DateTime64(6, 'UTC')`, which
 *      `windowFunnel` rejects ("Illegal type DateTime64(6, 'UTC') of first
 *      argument…"). We cast to plain `DateTime` first.
 *   2. HogQL's `toDate` is single-arg only. To honour a per-user `tz` for
 *      day-bucketing we wrap with `toTimeZone(timestamp, tz)` before
 *      truncating — same pattern as `sources.ts` uses post-fix.
 *
 * Splitting the build out as a pure function keeps the SQL unit-testable
 * without I/O — same trick as `mrr.helper.ts` on the Stripe side.
 */
export function buildFunnelHogql(
  steps: FunnelStepConfig[],
  conversionWindowSeconds: number,
  dateFrom: string,
  dateTo: string,
  tz: string = 'UTC',
): { query: string; values: Record<string, string> } {
  const safeWindow = Math.max(1, Math.floor(conversionWindowSeconds))
  // Step event names travel as `{step0}`, `{step1}`, … placeholders.
  const values: Record<string, string> = { ...dateRangeValues(dateFrom, dateTo) }
  const stepConds = steps
    .map((s, i) => {
      values[`step${i}`] = s.eventName
      return `event = {step${i}}`
    })
    .join(', ')

  const tzTs = tzWrappedTimestamp(tz)

  // Parens around BETWEEN are load-bearing — HogQL's AND binds tighter
  // than BETWEEN, so without them the parser reads
  // `(event = X AND toDate(timestamp)) BETWEEN …` and crashes on the
  // string-AND-Date type mismatch. `toDateTime(...)` fixes windowFunnel's
  // refusal of `DateTime64`. The outer GROUP BY step returns ≤ steps.length
  // rows, so PostHog's default LIMIT never truncates it.
  //
  // Only the steps' events are read: `windowFunnel` ignores every other
  // event anyway, and without this filter a big project grouped every
  // event of every visitor in the range by person (millions of rows) just
  // to throw almost all of them away.
  const stepList = steps.map((_, i) => `{step${i}}`).join(', ')
  const query = `SELECT step, count() FROM (SELECT person_id, windowFunnel(${safeWindow})(toDateTime(${tzTs}), ${stepConds}) AS step FROM events WHERE event IN (${stepList}) AND ${tzDateRangeCondition(tz)} GROUP BY person_id) WHERE step > 0 GROUP BY step ORDER BY step`
  return { query, values }
}

/**
 * Run a windowFunnel HogQL query and return the cumulative per-step result.
 *
 * Posthog returns rows like `[step, count]` where `step` is the deepest
 * step each user reached. We bucket them, then cumulate from the deepest
 * back so `out[i]` = "users who hit at least step i+1". This is the shape
 * the funnel card renders directly.
 */
export async function fetchPosthogFunnel(
  client: PosthogApiClient,
  steps: FunnelStepConfig[],
  conversionWindowSeconds: number,
  dateFrom: string,
  dateTo: string,
  logger: Logger,
  tz: string = 'UTC',
): Promise<{ steps: FunnelStepRow[] }> {
  if (steps.length < 2) {
    // Two-step minimum is enforced in the picker; this is a safety net so a
    // bad config doesn't fire a malformed HogQL query at PostHog.
    return { steps: [] }
  }

  const { query, values } = buildFunnelHogql(steps, conversionWindowSeconds, dateFrom, dateTo, tz)
  logger.debug(`  → posthog funnel HogQL: ${query}`)

  let json: { results?: [number, number][] }
  try {
    json = (await client.queryHogql(query, values)) as { results?: [number, number][] }
  } catch (err) {
    // Never an empty funnel: "PostHog is down" is not "nobody did this".
    logger.error(`PostHog funnel query failed: ${String(err)}`)
    throw err
  }

  // `results` is a histogram of *deepest step reached*. Bucket into a fixed
  // array sized to `steps.length`, then cumulate from the right so each
  // entry is "users who reached at least this step".
  const histogram = new Array<number>(steps.length).fill(0)
  for (const [stepIdx, count] of json.results ?? []) {
    const i = Math.max(0, Math.min(steps.length - 1, Number(stepIdx) - 1))
    histogram[i] = (histogram[i] ?? 0) + (Number(count) || 0)
  }
  const cumulative = new Array<number>(steps.length).fill(0)
  // Walk right-to-left: anyone who reached step k also reached k-1, k-2, ..., 0.
  for (let i = steps.length - 1; i >= 0; i--) {
    cumulative[i] = histogram[i] + (i + 1 < steps.length ? cumulative[i + 1] : 0)
  }

  const startCount = cumulative[0] || 0
  const rows: FunnelStepRow[] = steps.map((s, i) => {
    const count = cumulative[i]
    const prev = i === 0 ? count : cumulative[i - 1]
    return {
      name: s.eventName,
      count,
      conversionFromStart: startCount > 0 ? count / startCount : 0,
      conversionFromPrev: prev > 0 ? count / prev : 0,
    }
  })

  return { steps: rows }
}
