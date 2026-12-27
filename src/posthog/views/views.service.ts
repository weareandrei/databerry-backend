import {
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common'
import { ConnectionsRepository } from '../../connections/connections.repository'
import { ConnectionHealthService } from '../../connections/connection-health.service'
import { ConnectionMissingException } from '../../common/integration-errors'
import { buildViewFetchContext } from '../../common/view-fetch-context'
import {
  dateRangeValues,
  HOGQL_MAX_GROUP_ROWS,
  tzDateBucket,
  tzDateRangeCondition,
  tzWrappedTimestamp,
} from './live/hogql-utils'
import { getPosthogCredentials, PosthogCredentialsService } from '../connection/credentials'
import { describePosthogError, PosthogApiClient } from '../posthog-api.client'
import { ViewsRepository } from '../../views/views.repository'
import {
  fetchPosthogFunnel,
  type FunnelStepConfig,
  type FunnelStepRow,
} from './live/funnel'
import {
  fetchPosthogRetention,
  type RetentionConfig,
  type RetentionPeriod,
  type RetentionRow,
} from './live/retention'
import { fetchPosthogUsersList, type PosthogUserRow } from './live/users'
import {
  fetchPosthogEventCountByBucket,
  listPosthogEventNames,
} from './live/sources'
import { hourlyBucketCount } from '../../common/tz'

interface LoadedView {
  config: Record<string, unknown>
  client: PosthogApiClient
}

/**
 * Enumerate the inclusive calendar dates `from`…`to` as
 * `YYYY-MM-DD` keys — the same format `fetchPosthogEventCountByBucket`
 * emits for daily buckets. Steps UTC midnights (fixed 24 h hops, so
 * no DST drift); the keys are plain calendar labels, so UTC stepping
 * lands on consecutive local dates regardless of tz.
 */
function enumerateDateKeys(from: string, to: string): string[] {
  const keys: string[] = []
  const start = Date.parse(`${from}T00:00:00Z`)
  const end = Date.parse(`${to}T00:00:00Z`)
  if (Number.isNaN(start) || Number.isNaN(end)) return keys
  for (let t = start; t <= end; t += 86_400_000) {
    keys.push(new Date(t).toISOString().slice(0, 10))
  }
  return keys
}

@Injectable()
export class PosthogViewsService {
  private readonly logger = new Logger(PosthogViewsService.name)

  constructor(
    private readonly connectionsRepository: ConnectionsRepository,
    private readonly viewsRepository: ViewsRepository,
    private readonly posthogCredentialsService: PosthogCredentialsService,
    private readonly health: ConnectionHealthService,
  ) {}

  /**
   * Run a PostHog query for `connectionId`, recording the outcome on the
   * connection's health. A failure is thrown, never turned into an empty
   * result: "PostHog is down" must not look like "no data" (the widgets
   * and chat tools all handle errors and say so).
   */
  private async tracked<T>(connectionId: string, work: () => Promise<T>): Promise<T> {
    let result: T
    try {
      result = await work()
    } catch (err) {
      throw await this.failed(connectionId, err)
    }
    await this.health.markOk(connectionId)
    return result
  }

  /**
   * Record a failed query on health, then return the error to throw: a 502
   * whose body says why (`reason`, see `PosthogErrorReason`) and what to do
   * (`message`), so a tile can say "the key lost its query permission"
   * instead of a bare "couldn't load". `statusCode` in the body tells the
   * frontend this 502 came from us (the backend is up), not from a proxy.
   */
  private async failed(connectionId: string, err: unknown): Promise<HttpException> {
    this.logger.error(`PostHog query API error: ${String(err)}`)
    await this.health.markFailure(connectionId, err)
    const { reason, message } = describePosthogError(err)
    return new HttpException(
      {
        statusCode: HttpStatus.BAD_GATEWAY,
        error: 'POSTHOG_ERROR',
        integration: 'posthog',
        connectionId,
        reason,
        message,
      },
      HttpStatus.BAD_GATEWAY,
    )
  }

  /**
   * Shared preamble: ownership check + view config + PostHog credentials.
   * Originally inlined in `fetchLiveValue`; pulled out so the new funnel /
   * retention / users methods don't repeat the same 4-DB-roundtrip dance.
   */
  private async loadViewAndCreds(
    connectionId: string,
    viewId: string,
    userId: string,
  ): Promise<LoadedView> {
    const { data: conn, error: connErr } = await this.connectionsRepository.findIdByConnectionAndUser(
      connectionId,
      userId,
    )
    if (connErr || !conn) throw new ConnectionMissingException('posthog', connectionId)

    const { data: view, error: viewErr } = await this.viewsRepository.findConfigById(
      viewId,
      userId,
    )
    if (viewErr || !view) throw new NotFoundException('View not found')

    const ph = await getPosthogCredentials(connectionId, this.posthogCredentialsService)
    if (!ph) throw new NotFoundException('PostHog credentials not found')

    return { config: (view.config ?? {}) as Record<string, unknown>, client: new PosthogApiClient(ph) }
  }

  /**
   * Connection-only variant of `loadViewAndCreds` — used by callers
   * that work with a PostHog connection directly without going
   * through a view config (e.g. the Ask-AI chat tools, which let the
   * user query events ad-hoc by name). Same ownership check; just
   * skips the views-table lookup.
   *
   * Kept separate rather than making `viewId` optional on the
   * combined helper so the type signatures stay honest about what
   * each caller actually needs.
   */
  private async loadCredsForConnection(
    connectionId: string,
    userId: string,
  ): Promise<PosthogApiClient> {
    const { data: conn, error } = await this.connectionsRepository.findIdByConnectionAndUser(
      connectionId,
      userId,
    )
    if (error || !conn) throw new ConnectionMissingException('posthog', connectionId)

    const ph = await getPosthogCredentials(connectionId, this.posthogCredentialsService)
    if (!ph) throw new NotFoundException('PostHog credentials not found')
    return new PosthogApiClient(ph)
  }

  /**
   * List up to 200 distinct event names recently seen on the PostHog
   * project backing this connection. Same payload the conversion-
   * event picker uses, exposed for the chat tool so the model can
   * discover the exact event name a user is asking about (HogQL is
   * case-sensitive and there's no fuzzy-match operator we'd want
   * to lean on for this).
   *
   * 200 is PostHog's `event_definitions/?limit=200` cap — anything
   * more requires pagination we don't currently implement. In
   * practice solo-founder projects emit a handful of named events
   * plus PostHog's autocaptured `$pageview` / `$identify`, so 200
   * is more headroom than necessary.
   */
  async listEventNamesForConnection(
    connectionId: string,
    userId: string,
  ): Promise<string[]> {
    const client = await this.loadCredsForConnection(connectionId, userId)
    return this.tracked(connectionId, () => listPosthogEventNames(client, this.logger))
  }

  /**
   * Count occurrences of a specific PostHog event over `[dateFrom,
   * dateTo]` (both inclusive, YYYY-MM-DD). Returns per-day buckets
   * AND a precomputed total — the model can pick whichever shape
   * suits the question ("how many in the last week" → total; "show
   * me the trend" → buckets).
   *
   * Edge cases covered:
   *   - Event name doesn't match any rows in PostHog → returns
   *     `{ total: 0, buckets: [] }`. The chat layer surfaces this
   *     as "no events found" rather than an error.
   *   - dateFrom > dateTo → PostHog returns no rows; total = 0.
   *     We deliberately don't validate here; the model handles
   *     "did you mean a different range?" in its reply.
   *   - Wide date range (e.g. 365 days) → PostHog handles bucketing
   *     server-side; we just relay the rows. Cost concerns live in
   *     PostHog's own query-cost model, not here.
   *
   * The underlying HogQL is the same one the conversion-rate view
   * uses (`fetchPosthogEventCountByBucket`), so the bucket key
   * format is "YYYY-MM-DD" in `tz`.
   */
  async fetchEventCountForChat(
    connectionId: string,
    userId: string,
    eventName: string,
    dateFrom: string,
    dateTo: string | undefined,
    tz: string = 'UTC',
  ): Promise<{ total: number; buckets: { date: string; count: number }[] }> {
    const client = await this.loadCredsForConnection(connectionId, userId)
    const { from, to, tz: tzLit } = buildViewFetchContext(dateFrom, dateTo, tz)
    const rows = await this.tracked(connectionId, () =>
      fetchPosthogEventCountByBucket(client, eventName, from, to, 'daily', this.logger, tzLit),
    )
    const buckets = rows.map(r => ({ date: r.bucketKey, count: r.value }))
    const total = buckets.reduce((sum, b) => sum + b.count, 0)
    return { total, buckets }
  }

  /**
   * Per-bucket count of an event over `[dateFrom, dateTo]` — wire
   * shape `{ points: ChartPoint[] }`, matching Stripe and GA's
   * chart-data endpoints. Used by the overview chart's cascade
   * dropdown to plot a PostHog event count as the secondary line
   * (or eventually primary bars).
   *
   * Distinct from `fetchChartData` (which reads a stored view's
   * config) — here the event name is passed directly so callers
   * don't need to create a throwaway view row for an ad-hoc pick.
   * Reuses the same `fetchPosthogEventCountByBucket` HogQL
   * `fetchEventCountForChat` uses, just reformatted into the
   * chart-data shape: per-bucket label + value, with the bucket
   * granularity matching the requested mode.
   *
   * Bucket alignment: the user passes the SAME mode + range here
   * that the overview chart's primary fetch uses, so the bucket
   * COUNTS match → the frontend can merge by index (a key-based join
   * would be sturdier; not built yet).
   */
  async fetchEventChartData(
    connectionId: string,
    eventName: string,
    userId: string,
    dateFrom?: string,
    dateTo?: string,
    mode?: 'daily' | 'weekly' | 'monthly',
    tz: string = 'UTC',
  ): Promise<{ points: { label: string; value: number }[] }> {
    const { from, to, tz: tzLit } = buildViewFetchContext(dateFrom, dateTo, tz)
    this.logger.log(
      `fetchEventChartData  connectionId=${connectionId}  eventName=${eventName}  ${from}→${to}  mode=${mode ?? '?'}  tz=${tzLit}`,
    )

    if (!eventName) {
      throw new NotFoundException('eventName query param is required')
    }

    const client = await this.loadCredsForConnection(connectionId, userId)
    // Daily mode → hourly buckets (matches what `useOverviewChartData`
    // gets from the project-overview backend). Anything else → daily.
    const granularity: 'hourly' | 'daily' =
      mode === 'daily' || (!mode && from === to) ? 'hourly' : 'daily'

    const rows = await this.tracked(connectionId, () =>
      fetchPosthogEventCountByBucket(client, eventName, from, to, granularity, this.logger, tzLit),
    )

    // DENSE-FILL the grid. `fetchPosthogEventCountByBucket` does a
    // HogQL `GROUP BY bucket`, so buckets with ZERO events are simply
    // absent from `rows`. Returning that sparse list is a bug for the
    // overview's secondary line:
    //   - the frontend index-merges this series with the chart's
    //     buckets, so trailing empty buckets (e.g. no signups Fri/Sat)
    //     have no point → render as `null` → the line GAPS OUT instead
    //     of dropping to 0;
    //   - worse, an empty bucket in the MIDDLE shifts every later
    //     point left by one index → counts land on the wrong day.
    // Emit exactly one point per bucket in range (0 for the empties),
    // ordered, so the overlay is correct AND continuous. The key
    // format matches `normalizeBucketKey`'s output for each
    // granularity ("YYYY-MM-DD" daily, "YYYY-MM-DDTHH:00:00" hourly).
    const valueByKey = new Map(rows.map(r => [r.bucketKey, r.value]))
    const keys =
      granularity === 'hourly'
        ? Array.from(
            { length: 24 },
            (_, h) => `${from}T${String(h).padStart(2, '0')}:00:00`,
          )
        : enumerateDateKeys(from, to)
    return { points: keys.map(key => ({ label: key, value: valueByKey.get(key) ?? 0 })) }
  }

  async fetchLiveValue(
    connectionId: string,
    viewId: string,
    userId: string,
    dateFrom?: string,
    dateTo?: string,
    tz: string = 'UTC',
  ): Promise<{ value: string | null; unavailable?: boolean; reason?: 'missing_event' }> {
    const { from, to, isSingleDay, tz: tzLit } = buildViewFetchContext(dateFrom, dateTo, tz)

    this.logger.log(
      `fetchLiveValue (posthog)  connectionId=${connectionId}  viewId=${viewId}  ${from}→${to}  tz=${tzLit}`,
    )

    const { config, client } = await this.loadViewAndCreds(connectionId, viewId, userId)
    const eventName = (config.eventName as string | undefined) ?? ''

    if (!eventName) {
      // A view without an event is a setup gap, not "zero events".
      this.logger.warn('No eventName in view config — unavailable')
      return { value: null, unavailable: true, reason: 'missing_event' }
    }

    // Event name + dates travel as placeholders (`values`), never spliced
    // into the query string. `tzDateRangeCondition` carries the
    // load-bearing parens around BETWEEN.
    const hogqlQuery = `SELECT count() FROM events WHERE event = {eventName} AND ${tzDateRangeCondition(tzLit)}`

    this.logger.debug(`PostHog HogQL: ${hogqlQuery}`)

    try {
      const json = (await client.queryHogql(hogqlQuery, {
        eventName,
        ...dateRangeValues(from, to),
      })) as { results?: [[number]] }
      const count = json.results?.[0]?.[0] ?? 0
      const value = String(count)

      this.logger.log(`fetchLiveValue → ${value}`)

      // Only persist to views_values for single-day queries (daily table).
      if (isSingleDay) {
        await this.viewsRepository.upsertSingleDayValue(viewId, value, from)
      }

      await this.health.markOk(connectionId)
      return { value }
    } catch (err) {
      throw await this.failed(connectionId, err)
    }
  }

  /**
   * Time-series chart for `daily_counter` views in chart mode
   * (`config.displayMode === 'chart'`). Returns one bucket per
   * day-or-hour over the requested range — same `ChartPoint`-style
   * shape as the Stripe + GA chart endpoints, so the frontend can
   * funnel them through the shared `<ViewCardChart>` renderer.
   *
   * Bucketing rules mirror the other providers:
   *   - single-day request → 24 hourly buckets, labelled "12am" … "11pm"
   *   - multi-day request  → one bucket per day, labelled by day-of-week
   *
   * Authentication: same ownership check as `fetchLiveValue` via
   * `loadViewAndCreds`. The HogQL uses `{placeholders}` for the event name
   * and dates, same as the live-value path.
   */
  async fetchChartData(
    connectionId: string,
    viewId: string,
    userId: string,
    dateFrom?: string,
    dateTo?: string,
    tz: string = 'UTC',
  ): Promise<{
    points: { label: string; value: number }[]
    unavailable?: boolean
    reason?: 'missing_event'
  }> {
    const { from, to, isSingleDay, tz: tzLit } = buildViewFetchContext(dateFrom, dateTo, tz)

    this.logger.log(
      `fetchChartData (posthog daily_counter)  connectionId=${connectionId}  viewId=${viewId}  ${from}→${to}  tz=${tzLit}`,
    )

    const { config, client } = await this.loadViewAndCreds(connectionId, viewId, userId)
    const eventName = (config.eventName as string | undefined) ?? ''
    if (!eventName) {
      this.logger.warn('No eventName in view config — unavailable')
      return { points: [], unavailable: true, reason: 'missing_event' }
    }

    // For a single-day request we bucket by hour; for ranges, by day. The
    // bucket dimension stays inside the WHERE-filtered subquery so we don't
    // pull non-matching events into the timezone-bucketing math.
    //
    // Use `tzWrappedTimestamp` for the inner `toTimeZone(...)` instead of
    // hand-rolling — the helper quotes the tz literal correctly. An
    // earlier draft inlined `toTimeZone(timestamp, ${tzLit})` (no quotes
    // around the tz string), which caused HogQL to parse the timezone
    // name as a column reference and 500 the request — surfaced to the
    // user as the "Couldn't load value" badge in daily mode while
    // weekly/monthly worked fine (those go through `tzDateBucket`,
    // which already routes through the helper).
    const bucketExpr = isSingleDay
      ? `toHour(${tzWrappedTimestamp(tzLit)})`
      : tzDateBucket(tzLit)
    //
    // One row per bucket: a range over ~100 days exceeds PostHog's default
    // 100-row cap, so LIMIT explicitly and order newest first so a cap can
    // only ever drop the oldest days (the bucketers below index by key, so
    // row order doesn't matter to them).
    const hogqlQuery =
      `SELECT ${bucketExpr} AS b, count() ` +
      `FROM events WHERE event = {eventName} AND ${tzDateRangeCondition(tzLit)} ` +
      `GROUP BY b ORDER BY b DESC LIMIT ${HOGQL_MAX_GROUP_ROWS}`

    this.logger.debug(`PostHog HogQL: ${hogqlQuery}`)

    let json: { results?: [string | number, number][] }
    try {
      json = (await client.queryHogql(hogqlQuery, {
        eventName,
        ...dateRangeValues(from, to),
      })) as { results?: [string | number, number][] }
      await this.health.markOk(connectionId)
    } catch (err) {
      throw await this.failed(connectionId, err)
    }

    // Daily mode returns "YYYY-MM-DD" date strings; hourly mode returns
    // integer hour-of-day (0..23). Both come back as a single-row tuple
    // shape from PostHog: `[bucketKey, count]`.
    const rows = json.results ?? []

    const points = isSingleDay
      ? bucketHourly(rows as [number, number][], from, tzLit)
      : bucketDaily(rows as [string, number][], from, to)

    return { points }
  }

  /**
   * Funnel — counts users who progressed through 2–5 ordered events
   * within `conversionWindowSeconds`. Wire shape is `{ steps: [...] }`
   * with cumulative counts + per-step conversion percentages.
   */
  async fetchFunnel(
    connectionId: string,
    viewId: string,
    userId: string,
    dateFrom?: string,
    dateTo?: string,
    tz: string = 'UTC',
  ): Promise<{ steps: FunnelStepRow[]; unavailable?: boolean }> {
    const { from, to, tz: tzLit } = buildViewFetchContext(dateFrom, dateTo, tz)

    this.logger.log(
      `fetchFunnel (posthog)  connectionId=${connectionId}  viewId=${viewId}  ${from}→${to}  tz=${tzLit}`,
    )

    const { config, client } = await this.loadViewAndCreds(connectionId, viewId, userId)
    const steps = (config.steps as FunnelStepConfig[] | undefined) ?? []
    // 7 days is the same default we expose in the picker; if for some reason
    // a view persisted without one (older drafts, manual SQL edits), we fall
    // back to the same value rather than 0 (which would void the funnel).
    const window = (config.conversionWindowSeconds as number | undefined) ?? 86400 * 7

    if (steps.length < 2) {
      this.logger.warn(`Funnel needs ≥2 steps; got ${steps.length}`)
      return { steps: [] }
    }

    return this.tracked(connectionId, () =>
      fetchPosthogFunnel(client, steps, window, from, to, this.logger, tzLit),
    )
  }

  /**
   * Retention — cohort heatmap. `dateTo` anchors the most-recent cohort row;
   * the cohort window walks back `cohortCount` periods from there. The
   * global picker's `dateFrom` is intentionally ignored here (see comments
   * in `retention.ts:buildRetentionHogql`).
   */
  async fetchRetention(
    connectionId: string,
    viewId: string,
    userId: string,
    _dateFrom?: string,
    dateTo?: string,
    tz: string = 'UTC',
  ): Promise<{
    cohorts: RetentionRow[]
    periodLabel: RetentionPeriod
    unavailable?: boolean
  }> {
    const { to, tz: tzLit } = buildViewFetchContext(undefined, dateTo, tz)

    this.logger.log(
      `fetchRetention (posthog)  connectionId=${connectionId}  viewId=${viewId}  dateTo=${to}  tz=${tzLit}`,
    )

    const { config, client } = await this.loadViewAndCreds(connectionId, viewId, userId)
    const retentionConfig: RetentionConfig = {
      startEvent: (config.startEvent as string | undefined) ?? '$pageview',
      returnEvent: (config.returnEvent as string | undefined) ?? '$pageview',
      period: (config.period as RetentionPeriod | undefined) ?? 'day',
      cohortCount: (config.cohortCount as number | undefined) ?? 7,
      retentionPeriods: (config.retentionPeriods as number | undefined) ?? 7,
    }

    // Tracked like the other views: a failure is recorded and thrown, not
    // shown as an empty heatmap.
    return this.tracked(connectionId, () =>
      fetchPosthogRetention(client, retentionConfig, to, this.logger, tzLit),
    )
  }

  /**
   * Users — wraps the existing `fetchPosthogUsersList`. No view config
   * required in v1; the date range gates the query window.
   */
  async fetchUsers(
    connectionId: string,
    viewId: string,
    userId: string,
    dateFrom?: string,
    dateTo?: string,
    tz: string = 'UTC',
  ): Promise<{ users: PosthogUserRow[]; unavailable?: boolean }> {
    const { from, to, tz: tzLit } = buildViewFetchContext(dateFrom, dateTo, tz)

    this.logger.log(
      `fetchUsers (posthog)  connectionId=${connectionId}  viewId=${viewId}  ${from}→${to}  tz=${tzLit}`,
    )

    const { client } = await this.loadViewAndCreds(connectionId, viewId, userId)
    const users = await this.tracked(connectionId, () =>
      fetchPosthogUsersList(client, from, to, 500, this.logger, tzLit),
    )
    return { users }
  }
}

const DAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

/**
 * Convert PostHog hourly rows ([hourOfDay, count]) into ordered points
 * with `12am`/`1am`/.../`11pm` labels. Mirrors the Stripe + GA hourly chart
 * shape so `<ViewCardChart>` renders identically across providers. For
 * "today" we truncate to current-hour-plus-one (no future bars).
 *
 * `tz` matters: the HogQL query above buckets events by
 * `toHour(toTimeZone(timestamp, tz))` — i.e. user-local hour. So
 * truncation must also use user-local hour, otherwise the trailing
 * hours of the day get clipped for any user outside UTC. The previous
 * implementation used `new Date().getUTCHours()`, which silently cut
 * off everything past UTC noon for a +12 user and past UTC midnight for
 * a +N>0 user once their local time crossed into "tomorrow" UTC.
 */
function bucketHourly(
  rows: [number, number][],
  dateStr: string,
  tz: string,
): { label: string; value: number }[] {
  const hoursInBucket = hourlyBucketCount(dateStr, tz)

  const buckets = new Array<number>(hoursInBucket).fill(0)
  for (const [h, c] of rows) {
    if (typeof h === 'number' && h >= 0 && h < hoursInBucket) buckets[h] = c
  }
  return buckets.map((value, h) => ({ label: fmtHour(h), value }))
}

/**
 * Convert PostHog daily rows ([YYYY-MM-DD, count]) into one ordered point
 * per day in [dateFrom, dateTo], labelled by day-of-week to match the
 * Stripe + GA weekly/monthly chart layout.
 */
function bucketDaily(
  rows: [string, number][],
  dateFrom: string,
  dateTo: string,
): { label: string; value: number }[] {
  const start = new Date(`${dateFrom}T00:00:00Z`)
  const end = new Date(`${dateTo}T00:00:00Z`)
  const numDays =
    Math.round((end.getTime() - start.getTime()) / (1000 * 60 * 60 * 24)) + 1

  const byKey = new Map<string, number>()
  for (const [dateKey, count] of rows) byKey.set(dateKey, count)

  const out: { label: string; value: number }[] = new Array(numDays)
  for (let i = 0; i < numDays; i++) {
    const d = new Date(start)
    d.setUTCDate(start.getUTCDate() + i)
    const key = d.toISOString().split('T')[0]
    out[i] = {
      label: DAY_LABELS[d.getUTCDay()],
      value: byKey.get(key) ?? 0,
    }
  }
  return out
}

function fmtHour(h: number): string {
  if (h === 0) return '12am'
  if (h < 12) return `${h}am`
  if (h === 12) return '12pm'
  return `${h - 12}pm`
}
