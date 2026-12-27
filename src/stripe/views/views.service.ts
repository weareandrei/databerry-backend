import { Injectable, Logger, NotFoundException } from '@nestjs/common'
import { ConnectionsRepository } from '../../connections/connections.repository'
import { ViewsService } from '../../views/views.service'
import { ConnectionMissingException } from '../../common/integration-errors'
import { buildViewFetchContext } from '../../common/view-fetch-context'
import { StripeRepository } from '../stripe.repository'
import {
  fetchAccountCharges,
  fetchActiveSubsAndMrr,
  fetchChurnRate30d,
  fetchTopCustomers,
  getAccountDataState,
  getConnectionProductFilter,
  getStripeAccountIdForConnection,
  type ChargeRow,
  type TopCustomerRow,
} from './storage-queries'
import type { ChartPoint } from './stripe-api.helpers'

/**
 * `GET /stripe/views/live-value` body. `value` is null when it can't be
 * known; then `unavailable` is set and `reason` says why:
 *   - 'missing_permissions': the key can't read what this tile needs
 *     (`missingPermissions` names it — e.g. ['subscriptions'] for MRR);
 * `importing` = the first 90-day import is still running, so the value
 * covers only what's been imported so far (not a real 0).
 */
export interface StripeLiveValue {
  value: string | null
  unavailable?: boolean
  currency?: string | null
  reason?: 'missing_permissions'
  missingPermissions?: string[]
  importing?: boolean
}

/** Which resource each tile's value comes from. */
const TILE_RESOURCE: Record<string, string> = {
  stripe_gross_today: 'charges',
  stripe_gross: 'charges',
  stripe_mrr: 'subscriptions',
  stripe_active_subs: 'subscriptions',
  stripe_churn_rate: 'subscriptions',
}
import {
  addDaysToDateStr,
  dateStrInTz,
  hourInTz,
  hourlyBucketCount,
  todayInTz,
  validTzOrUtc,
} from '../../common/tz'

/**
 * View types backed by `fetchLiveValue`. Centralised so the dispatch check
 * and any future registry can share one source of truth.
 *
 * `stripe_top_customers` is intentionally NOT here — it returns a list, not
 * a string, and rides its own controller route + service method.
 *
 * `stripe_revenue_today` was merged into `stripe_gross` (the polymorphic
 * type that also serves the chart variant via `fetchChartData`). For the
 * value-mode flavour, the frontend sends `stripe_gross` and the backend
 * sums charges over the requested date range — same numeric output as the
 * old `stripe_revenue_today`. See `migrate-view-types-2026-05.ts` for the
 * one-shot DB rewrite that turned old rows into `stripe_gross + config.
 * displayMode='value'`.
 */
const LIVE_VALUE_TYPES = new Set([
  'stripe_gross_today',
  'stripe_gross',
  'stripe_mrr',
  'stripe_active_subs',
  'stripe_churn_rate',
])

import type { ChartMode } from '../../common/types'

const DAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTH_LABELS = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
]

/**
 * Stripe view endpoints — Supabase-backed read layer. The actual Stripe API
 * is only touched at backfill / webhook / nightly-reconcile time; everything
 * users see is computed from `stripe_charges` (+ `stripe_line_items` when a
 * connection has a product filter active).
 *
 * Connection ownership: this service still verifies the connection belongs
 * to `userId` before doing any reads (via `getStripeAccountIdForConnection`'s
 * upstream connection lookup), so leaking another user's account ID is not
 * possible.
 */
@Injectable()
export class StripeViewsService {
  private readonly logger = new Logger(StripeViewsService.name)

  constructor(
    private readonly connectionsRepository: ConnectionsRepository,
    private readonly stripeRepository: StripeRepository,
    private readonly viewsService: ViewsService,
  ) {}

  async fetchLiveValue(
    connectionId: string,
    viewType: string,
    userId: string,
    dateFrom?: string,
    dateTo?: string,
    tz: string = 'UTC',
  ): Promise<StripeLiveValue> {
    const ctx = buildViewFetchContext(dateFrom, dateTo, tz)
    const { from, to } = ctx

    this.logger.log(
      `fetchLiveValue  connectionId=${connectionId}  viewType=${viewType}  ${from}→${to}  tz=${ctx.tz}`,
    )

    if (!LIVE_VALUE_TYPES.has(viewType)) {
      throw new NotFoundException(`Unknown live view type: ${viewType}`)
    }
    const result = await this.fetchLiveValueRaw(connectionId, viewType, userId, ctx, tz)
    return this.withDataState(connectionId, viewType, result)
  }

  /**
   * Mark a tile whose value isn't the whole truth: the key can't read its
   * resource (value → null, `reason`), or the first import is still
   * running (`importing`). Ownership was already checked by the read.
   */
  private async withDataState(
    connectionId: string,
    viewType: string,
    result: StripeLiveValue,
  ): Promise<StripeLiveValue> {
    if (result.unavailable) return result
    const accountId = await getStripeAccountIdForConnection(
      this.connectionsRepository,
      connectionId,
    )
    if (!accountId) return result
    const state = await getAccountDataState(this.stripeRepository, accountId)
    const resource = TILE_RESOURCE[viewType]
    if (resource && state.missingPermissions.includes(resource)) {
      return {
        value: null,
        unavailable: true,
        reason: 'missing_permissions',
        missingPermissions: state.missingPermissions,
        ...(result.currency !== undefined ? { currency: result.currency } : {}),
      }
    }
    return state.importing ? { ...result, importing: true } : result
  }

  private async fetchLiveValueRaw(
    connectionId: string,
    viewType: string,
    userId: string,
    ctx: ReturnType<typeof buildViewFetchContext>,
    tz: string,
  ): Promise<StripeLiveValue> {
    const { from, to, isSingleDay } = ctx

    // SaaS-metric tiles read `stripe_subscriptions` directly — no charge-set
    // bucketing. Date range is ignored (MRR/active/churn are point-in-time).
    if (
      viewType === 'stripe_mrr' ||
      viewType === 'stripe_active_subs' ||
      viewType === 'stripe_churn_rate'
    ) {
      return this.fetchSubscriptionMetric(connectionId, viewType, userId, from)
    }

    const { rows, accountId, currency } = await this.fetchChargesForConnection(
      connectionId,
      userId,
      from,
      to,
      tz,
    )

    if (!accountId) {
      // Connection exists but isn't a Stripe one (or the account hasn't been
      // linked yet). Surface as unavailable rather than throwing — the
      // frontend renders an empty tile, not an error toast.
      return { value: null, unavailable: true }
    }

    const total = rows.reduce((sum, r) => sum + r.amount, 0)
    const value = String(total)

    if (isSingleDay) {
      // Keep the views_values cache layer happy for cross-provider single-day
      // tiles. Reads still come from Supabase, so this is purely so the
      // existing scheduler / counters don't see a missing row.
      await this.viewsService.upsertValue(connectionId, viewType, value, from)
    }

    this.logger.log(`fetchLiveValue → ${value} ${currency ?? ''}`)
    // `currency` is additive on the wire: the value is minor units of THIS
    // currency (charges in other currencies are left out — see currency.ts).
    return { value, currency }
  }

  /**
   * Subscription-backed tiles (MRR, active subs, churn). Branched out of
   * `fetchLiveValue` because they share an account+filter resolution path
   * but read different storage. All three are point-in-time — date range
   * is intentionally not threaded through.
   *
   * Wire shape stays `{ value: string | null, unavailable?: true }` for
   * frontend consistency. Format conventions:
   *   - mrr:         cents-string ("12345" = $123.45)
   *   - active_subs: integer-string ("17")
   *   - churn_rate:  one-decimal percent string ("4.2")  — frontend appends '%'
   * `currency` is set for MRR (minor units of the account's primary currency).
   */
  private async fetchSubscriptionMetric(
    connectionId: string,
    viewType: 'stripe_mrr' | 'stripe_active_subs' | 'stripe_churn_rate',
    userId: string,
    cacheDate: string,
  ): Promise<{ value: string | null; unavailable?: boolean; currency?: string | null }> {
    const { data: conn } = await this.connectionsRepository.findIdByConnectionAndUser(
      connectionId,
      userId,
    )
    if (!conn) throw new ConnectionMissingException('stripe', connectionId)

    const accountId = await getStripeAccountIdForConnection(
      this.connectionsRepository,
      connectionId,
    )
    if (!accountId) return { value: null, unavailable: true }

    let value: string
    let currency: string | null | undefined

    if (viewType === 'stripe_churn_rate') {
      const { churnRate } = await fetchChurnRate30d(this.stripeRepository, accountId)
      value = (churnRate * 100).toFixed(1)
    } else {
      const productFilter = await getConnectionProductFilter(
        this.connectionsRepository,
        connectionId,
      )
      const mrr = await fetchActiveSubsAndMrr(
        this.stripeRepository,
        accountId,
        productFilter,
      )
      value = viewType === 'stripe_mrr' ? String(mrr.mrrCents) : String(mrr.activeSubs)
      if (viewType === 'stripe_mrr') currency = mrr.currency
    }

    // Cache for cross-provider single-value tiles. The metric is
    // point-in-time, but the cache key is per-day so it dovetails with the
    // existing scheduler infrastructure.
    await this.viewsService.upsertValue(connectionId, viewType, value, cacheDate)

    this.logger.log(`  ✓ fetchSubscriptionMetric → ${value}`)
    return currency === undefined ? { value } : { value, currency }
  }

  /**
   * Top customers list — separate from `fetchLiveValue` because the wire
   * shape is `Array<TopCustomerRow>`, not a single string. Mirrors
   * `CalendlyViewsService.fetchMeetings` in spirit.
   */
  async fetchTopCustomers(
    connectionId: string,
    userId: string,
    dateFrom?: string,
    dateTo?: string,
    tz: string = 'UTC',
  ): Promise<{ customers: TopCustomerRow[]; unavailable?: boolean; currency?: string | null }> {
    const ctx = buildViewFetchContext(dateFrom, dateTo, tz)
    const { from, to } = ctx
    tz = ctx.tz

    this.logger.log(
      `\n  ► fetchTopCustomers  connectionId=${connectionId}  ${from}→${to}  tz=${tz}`,
    )

    const { data: conn } = await this.connectionsRepository.findIdByConnectionAndUser(
      connectionId,
      userId,
    )
    if (!conn) throw new ConnectionMissingException('stripe', connectionId)

    const accountId = await getStripeAccountIdForConnection(
      this.connectionsRepository,
      connectionId,
    )
    if (!accountId) return { customers: [], unavailable: true }

    const productFilter = await getConnectionProductFilter(
      this.connectionsRepository,
      connectionId,
    )
    const { customers, currency } = await fetchTopCustomers(
      this.stripeRepository,
      accountId,
      productFilter,
      from,
      to,
      10,
      tz,
    )

    this.logger.log(`  ✓ fetchTopCustomers → ${customers.length} customer(s)`)
    // `amountCents` is minor units of `currency` (¥ has no cents) — additive on the wire.
    return { customers, currency }
  }

  async fetchChartData(
    connectionId: string,
    viewType: string,
    userId: string,
    dateFrom?: string,
    dateTo?: string,
    mode?: ChartMode,
    tz: string = 'UTC',
  ): Promise<ChartPoint[]> {
    this.logger.log(
      `\n  ► fetchChartData  connectionId=${connectionId}  viewType=${viewType}  ${dateFrom ?? '?'}→${dateTo ?? '?'}  mode=${mode ?? '?'}  tz=${tz}`,
    )
    tz = validTzOrUtc(tz)
    // The user's today, not UTC's — the range and bucket math below are
    // all in `tz`.
    const todayStr = todayInTz(tz)

    if (viewType === 'stripe_gross_today') {
      const { rows } = await this.fetchChargesForConnection(connectionId, userId, todayStr, todayStr, tz)
      return bucketByHour(rows, todayStr, /* truncateAtNow= */ true, tz)
    }

    if (viewType === 'stripe_gross_week') {
      const { from, to } = thisWeekRange(todayStr)
      const { rows } = await this.fetchChargesForConnection(connectionId, userId, from, to, tz)
      return bucketByDayLabels(rows, from, to, tz)
    }

    if (viewType === 'stripe_gross') {
      const { from, to } = buildViewFetchContext(dateFrom, dateTo, tz)
      const { rows } = await this.fetchChargesForConnection(connectionId, userId, from, to, tz)

      if (mode === 'daily' || (!mode && from === to)) {
        const truncate = from === todayStr
        return bucketByHour(rows, from, truncate, tz)
      }
      // Monthly mode buckets to ~5 weekly bars (labelled "May 1", "May 8"
      // …) instead of 30-something day labels — those collapsed into an
      // unreadable "Fri Sun Thu Wed Mon Tue Wed…" mush on a chart that's
      // only ~600px wide. `weekly` still falls through to the per-day
      // labels below (7 bars, one per weekday — readable on a week
      // range).
      if (mode === 'monthly') {
        return bucketByWeek(rows, from, to, tz)
      }
      return bucketByDayLabels(rows, from, to, tz)
    }

    throw new NotFoundException(`No chart data for view type: ${viewType}`)
  }

  /**
   * Verify the connection belongs to the user, resolve its stripe_account_id,
   * apply the per-connection product filter, and pull charges. Returns rows
   * shaped for downstream bucketing, all in `currency` (the account's
   * primary currency — see `currency.ts`).
   *
   * Returns `{ rows: [], accountId: null }` for a non-Stripe / unlinked
   * connection so callers can render an "unavailable" empty state.
   */
  private async fetchChargesForConnection(
    connectionId: string,
    userId: string,
    dateFrom: string,
    dateTo: string,
    tz: string = 'UTC',
  ): Promise<{ rows: ChargeRow[]; accountId: string | null; currency: string | null }> {
    const { data: conn } = await this.connectionsRepository.findIdByConnectionAndUser(
      connectionId,
      userId,
    )
    if (!conn) throw new ConnectionMissingException('stripe', connectionId)

    const accountId = await getStripeAccountIdForConnection(
      this.connectionsRepository,
      connectionId,
    )
    if (!accountId) return { rows: [], accountId: null, currency: null }

    const productFilter = await getConnectionProductFilter(
      this.connectionsRepository,
      connectionId,
    )
    const { rows, currency } = await fetchAccountCharges(
      this.stripeRepository,
      accountId,
      dateFrom,
      dateTo,
      productFilter,
      tz,
    )

    return { rows, accountId, currency }
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Bucket-stitching helpers — operate on the same `ChargeRow` shape regardless
// of whether the rows came from the unfiltered fast path or the line-item
// filter path. Mirrors the legacy `live/*.ts` outputs (same labels, same
// truncation behaviour) so the frontend is unchanged.
// ────────────────────────────────────────────────────────────────────────────

/**
 * Bucket charges into 24 hourly bars labelled `12am`/`1am`/.../`11pm`.
 * Hours, "today" detection, and the right-edge truncation all key off
 * the user's `tz` — so a user in Europe/Bucharest at 23:40 local sees
 * the chart extend to "11pm" with the late-night charges counted,
 * instead of getting clipped at "8pm" (= UTC's current hour). The
 * previous UTC-based implementation silently dropped any charges in
 * the trailing `userOffset` hours of the day.
 *
 * `truncateAtNow=false` is the path used by historical-day fetches —
 * past days always render the full 24 bars.
 */
function bucketByHour(rows: ChargeRow[], dateStr: string, truncateAtNow: boolean, tz: string): ChartPoint[] {
  const hoursInBucket = truncateAtNow ? hourlyBucketCount(dateStr, tz) : 24

  const buckets = new Array<number>(hoursInBucket).fill(0)
  for (const r of rows) {
    const hour = hourInTz(new Date(r.created), tz)
    if (hour < hoursInBucket) buckets[hour] += r.amount
  }
  return buckets.map((value, h) => ({ label: fmtHour(h), value }))
}

function fmtHour(h: number): string {
  if (h === 0) return '12am'
  if (h < 12) return `${h}am`
  if (h === 12) return '12pm'
  return `${h - 12}pm`
}

/**
 * Index (0-based) of the charge's calendar day in `tz`, counted from
 * `dateFrom`. The charge range is fetched in `tz` (local midnights), so
 * the day a charge falls on must be read in `tz` too — reading the UTC
 * date put late-evening charges on the next day's bar.
 */
function dayIndexInTz(created: string, dateFrom: string, tz: string): number {
  const local = dateStrInTz(new Date(created), tz)
  return Math.round(
    (Date.parse(`${local}T00:00:00Z`) - Date.parse(`${dateFrom}T00:00:00Z`)) / 86_400_000,
  )
}

function bucketByDayLabels(rows: ChargeRow[], dateFrom: string, dateTo: string, tz: string): ChartPoint[] {
  const start = new Date(`${dateFrom}T00:00:00Z`)
  const end = new Date(`${dateTo}T00:00:00Z`)
  const numDays =
    Math.round((end.getTime() - start.getTime()) / (1000 * 60 * 60 * 24)) + 1

  const buckets = new Array<number>(numDays).fill(0)
  for (const r of rows) {
    const dayIndex = dayIndexInTz(r.created, dateFrom, tz)
    if (dayIndex >= 0 && dayIndex < numDays) buckets[dayIndex] += r.amount
  }

  return buckets.map((value, i) => {
    const d = new Date(start)
    d.setUTCDate(start.getUTCDate() + i)
    return { label: DAY_LABELS[d.getUTCDay()], value }
  })
}

/**
 * Bucket charges into weekly bars for monthly mode. Week boundaries
 * anchor at `dateFrom` — i.e. May 1–31 splits as [May 1–7, May 8–14,
 * May 15–21, May 22–28, May 29–31] rather than aligning to ISO weeks
 * (Mon-Sun). Anchoring at `dateFrom` keeps the bar count predictable
 * (`Math.ceil(numDays / 7)` = 4 or 5) regardless of which weekday the
 * month starts on.
 *
 * Labels are RANGES (`"May 1 – 7"`, `"May 22 – 28"`) so a user reading
 * the chart understands "this bar is a week's worth of activity" — the
 * previous single-date labels (`"May 15"`) read as "a payment on May 15"
 * and got flagged for confusion. When a week straddles a month boundary
 * the end side spells out the month (`"Apr 28 – May 4"`) so it's
 * unambiguous; same-month weeks use the compact form.
 *
 * The last bucket can be partial — for May 2026 (31 days) the May
 * 29–31 bar covers 3 days. The label honours the actual end (capped at
 * `dateTo`), not start+6 — so the user sees the true window, never a
 * label promising days that aren't there.
 */
function bucketByWeek(rows: ChargeRow[], dateFrom: string, dateTo: string, tz: string): ChartPoint[] {
  const start = new Date(`${dateFrom}T00:00:00Z`)
  const end = new Date(`${dateTo}T00:00:00Z`)
  const numDays =
    Math.round((end.getTime() - start.getTime()) / (1000 * 60 * 60 * 24)) + 1
  const numWeeks = Math.max(1, Math.ceil(numDays / 7))

  const buckets = new Array<number>(numWeeks).fill(0)
  for (const r of rows) {
    const dayIndex = dayIndexInTz(r.created, dateFrom, tz)
    if (dayIndex < 0 || dayIndex >= numDays) continue
    const weekIndex = Math.floor(dayIndex / 7)
    buckets[weekIndex] += r.amount
  }

  return buckets.map((value, w) => {
    const bucketStart = new Date(start)
    bucketStart.setUTCDate(start.getUTCDate() + w * 7)
    // End = start + 6 days, but clamp to `end` so the LAST (partial)
    // week reads "May 29 – 31" instead of falsely promising "May 29 – Jun 4".
    const naiveEnd = new Date(bucketStart)
    naiveEnd.setUTCDate(bucketStart.getUTCDate() + 6)
    const bucketEnd = naiveEnd.getTime() > end.getTime() ? end : naiveEnd

    const sameMonth = bucketStart.getUTCMonth() === bucketEnd.getUTCMonth()
    const startLabel = `${MONTH_LABELS[bucketStart.getUTCMonth()]} ${bucketStart.getUTCDate()}`
    const endLabel = sameMonth
      ? String(bucketEnd.getUTCDate())
      : `${MONTH_LABELS[bucketEnd.getUTCMonth()]} ${bucketEnd.getUTCDate()}`
    // En-dash (–) rather than hyphen (-) reads better in number-range
    // labels at small font sizes. Matches the typographic convention
    // used elsewhere in the app's date headers.
    return { label: `${startLabel} – ${endLabel}`, value }
  })
}

/** Monday → `todayStr` (the user's today, in their tz). */
function thisWeekRange(todayStr: string): { from: string; to: string } {
  const day = new Date(`${todayStr}T00:00:00Z`).getUTCDay()
  const daysSinceMonday = day === 0 ? 6 : day - 1
  return { from: addDaysToDateStr(todayStr, -daysSinceMonday), to: todayStr }
}
