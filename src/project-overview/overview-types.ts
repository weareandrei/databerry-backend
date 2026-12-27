import type { ConnectionErrorKind, ConnectionStatus } from '../connections/connection-health'
import type { ProjectSettings } from '../project-settings/project-settings.service'
import type { BucketGranularity } from '../google-analytics/google-analytics-data.client'
import type { ChartMode } from '../common/types'

/** Alias kept for the existing import surface (controller, frontend
 *  mirror) — canonical union lives in `common/types.ts`. */
export type OverviewMode = ChartMode
export type PrimaryMetric = 'visitors' | 'pageviews' | 'conversions' | 'revenue'
export type SecondaryMetric =
  | 'conversion_rate'
  | 'bounce_rate'
  | 'avg_session_sec'
  | 'revenue'
  | null

/**
 * The connection that drives the traffic/sources panel for a project.
 * `pickTrafficProvider` returns one of these (or null when no eligible
 * connection is set). Carried through `fetchChart` as part of the
 * shared context object so the metric accumulators don't each have to
 * thread the same value.
 */
export type TrafficProvider =
  | { type: 'google_analytics'; connectionId: string }
  | { type: 'posthog'; connectionId: string }

/**
 * How the traffic provider answered THIS request — lets the frontend tell
 * apart the three states that used to look identical:
 *   - `provider: null`                       → nothing connected (show "connect")
 *   - `provider` set, `providerStatus: 'ok'` → connected, data is real
 *                                              (possibly empty)
 *   - `provider` set, any other status       → connected but failing:
 *       'needs_reauth' — reconnect (`providerConnectionId` is the one to
 *                        reconnect), 'needs_setup' — GA property not
 *                        selected, 'error' — provider error, try later.
 * Absent when the request didn't query the provider (e.g. the Users tab
 * on GA, or a revenue-only chart).
 */
export type OverviewProviderStatus = ConnectionStatus

/** Added to every traffic-backed overview response. */
export interface OverviewProviderHealth {
  providerStatus?: OverviewProviderStatus
  /** The connection behind `provider` (set whenever `provider` is). */
  providerConnectionId?: string
}

/** Result of one guarded provider call. */
export type ProviderCall<T> = { ok: true; value: T } | { ok: false; status: ConnectionErrorKind }

export interface OverviewBucket {
  label: string
  total: number
  bySource: { source: string; label: string; color: string; value: number }[]
  secondary: number | null
  /** First day, `YYYY-MM-DD`. Only with `bucketSize`. */
  start?: string
  /** The column today (or this hour) is in: not over yet. Only with `bucketSize`. */
  partial?: true
  /** Hasn't started: an empty column, kept so the whole period shows. Only with `bucketSize`. */
  future?: true
}

/**
 * Why a series is missing: `not_connected` — no tool for it (analytics, or
 * Stripe for revenue); `not_set_up` — no signup event picked; `not_supported`
 * — the connected tool doesn't have it (PostHog has no bounce rate);
 * `failed` — the tool is there but couldn't be read (see `providerStatus`).
 */
export type UnavailableReason = 'not_connected' | 'not_set_up' | 'not_supported' | 'failed'

export interface OverviewChartResponse {
  buckets: OverviewBucket[]
  totalPrimary: number
  totalSecondary: number | null
  primaryUnavailable?: boolean
  secondaryUnavailable?: boolean
  /** Set with `primaryUnavailable`. */
  primaryUnavailableReason?: UnavailableReason
  /** Set with `secondaryUnavailable`. */
  secondaryUnavailableReason?: UnavailableReason
  trafficProvider: 'google_analytics' | 'posthog' | null
  /** Status of `trafficProvider` for this request — see `OverviewProviderStatus`. */
  providerStatus?: OverviewProviderStatus
  providerConnectionId?: string
}

export interface OverviewSourcesResponse extends OverviewProviderHealth {
  sources: { source: string; label: string; color: string; visitors: number; share: number }[]
  /**
   * `null` when no traffic provider is connected for this project,
   * otherwise the connected provider. Lets the frontend tell "connect
   * an analytics tool" apart from "connected, but no traffic in this
   * range" — mirrors the `provider` field the countries / pages / users
   * responses already return. Without it the sources panel showed
   * "No analytics tool connected yet." on any empty result, including
   * a live connection with zero traffic for the day.
   */
  provider: 'google_analytics' | 'posthog' | null
}

export interface OverviewUser {
  /** Opaque per-user identifier from the provider (PostHog `distinct_id`). */
  pseudoId: string
  /** Raw source (domain or sentinel). Normalised + reused for colour/label. */
  source: string
  label: string
  color: string
  /** Active span within the range, in seconds. */
  sessionSec: number
  /** ISO-8601 timestamp of the user's most recent pageview. */
  lastSeen: string
}

export interface OverviewCountry {
  /** ISO 3166-1 alpha-2 code (e.g. 'US', 'GB'). Stable key for flags. */
  countryCode: string
  /** Display name. May be empty when PostHog didn't denormalise the name. */
  countryName: string
  /** Distinct-visitor count from this country in the range. */
  visitors: number
  /** Share of the panel total (0–1). Precomputed server-side. */
  share: number
}

export interface OverviewCountriesResponse extends OverviewProviderHealth {
  countries: OverviewCountry[]
  /**
   * `null` when no provider is connected, `'google_analytics'` when GA
   * is the project's traffic source (currently unsupported for the
   * per-country rollup — same rationale as the legacy users panel),
   * `'posthog'` for successful queries.
   */
  provider: 'google_analytics' | 'posthog' | null
}

/** One row of the Pages tab. `share` is pageview-based. */
export interface OverviewPage {
  path: string
  pageviews: number
  visitors: number
  share: number
}

export interface OverviewPagesResponse extends OverviewProviderHealth {
  pages: OverviewPage[]
  /** Same provider semantics as the countries response. Pages are
   *  supported on BOTH providers (GA via `pagePath`, PostHog via
   *  `$pathname`). */
  provider: 'google_analytics' | 'posthog' | null
}

export interface OverviewUsersResponse extends OverviewProviderHealth {
  users: OverviewUser[]
  /**
   * `null` when no connection is configured, `'google_analytics'` when the
   * project's traffic provider is GA (currently unsupported for per-user
   * rollups — frontend renders a "switch to PostHog" empty state), or
   * `'posthog'` when results are from PostHog.
   */
  provider: 'google_analytics' | 'posthog' | null
}

/**
 * Per-bucket source breakdown — keyed by normalised source key
 * (`google`, `direct`, `other:tinylaunch.com`, …). Mutated in place by
 * the metric accumulators; flattened into `OverviewBucket.bySource` at
 * response-build time.
 */
export type BucketSourceMap = Map<
  string,
  { label: string; color: string; value: number }
>

/**
 * Shared fetch context for the chart — bundles the inputs that all
 * three pipeline stages (primary metric, secondary metric, response
 * build) need so each can be a single-arg method.
 */
export interface ChartFetchContext {
  userId: string
  projectId: string
  dateFrom: string
  dateTo: string
  gran: BucketGranularity
  tz: string
  provider: TrafficProvider | null
  projectSettings: ProjectSettings
  buckets: Bucket[]
  /**
   * Worst outcome of the traffic-provider calls made so far for this
   * chart (`null` = none made). First failure wins over 'ok'.
   */
  trafficStatus: OverviewProviderStatus | null
}

export interface Bucket {
  /** Label shown on the X-axis */
  label: string
  /** Start of this bucket in UTC */
  start: Date
  /** End (exclusive) of this bucket in UTC */
  end: Date
  /** Keys used by GA / PostHog / unix — precomputed for efficient lookup */
  gaKey: string // "YYYYMMDDHH" hourly, "YYYYMMDD" daily (GA4 dimension format)
  phHourlyKey: string // "YYYY-MM-DDTHH:00:00" posthog hourly
  phDailyKey: string // "YYYY-MM-DD"
  unix: number
}

/** What the fetchers that work on days, weeks and months need to know. */
export type PeriodFetchContext = Pick<
  ChartFetchContext,
  'userId' | 'projectId' | 'tz' | 'provider' | 'projectSettings' | 'trafficStatus'
>

export const OVERVIEW_NUMBER_METRICS = [
  'visitors',
  'pageviews',
  'revenue',
  'conversion_rate',
  'avg_session_sec',
] as const
export type OverviewNumberMetric = (typeof OVERVIEW_NUMBER_METRICS)[number]

export interface OverviewNumber {
  value: number
  /** In `previousFrom`–`previousTo`; null = nothing to compare with. */
  previous: number | null
}

export interface OverviewNumbersResponse extends OverviewProviderHealth {
  /** Only the metrics asked for. null = its tool isn't connected, or failed. */
  numbers: Partial<Record<OverviewNumberMetric, OverviewNumber | null>>
  previousFrom: string
  previousTo: string
  /** Lower-case ISO code; null when there's no revenue. */
  revenueCurrency: string | null
  trafficProvider: 'google_analytics' | 'posthog' | null
}

export interface WorkspaceTotals {
  totalVisitors: number
  totalRevenue: number
  revenueCurrency: string | null
}

/** A traffic connection whose visitors aren't in the workspace totals. */
export interface WorkspaceTrafficIssue {
  connectionId: string
  type: TrafficProvider['type']
  /** `timeout`: it didn't answer in time. The rest as in `OverviewProviderStatus`. */
  status: ConnectionErrorKind | 'timeout'
}

export interface WorkspaceTotalsWithPrevious extends Omit<WorkspaceTotals, 'totalVisitors'> {
  /**
   * Visitors of every traffic connection that answered (see `trafficIssues`
   * for those that didn't); null = none connected, or none answered.
   */
  totalVisitors: number | null
  /** null = nothing to compare with. */
  previousVisitors: number | null
  previousRevenue: number | null
  /** The days the previous numbers are of — see `comparisonPeriod`. */
  previousFrom: string
  previousTo: string
  hasRevenueSource: boolean
  /** Any project has an analytics tool; null = the projects couldn't be read. */
  hasTrafficSource: boolean | null
  /** Analytics tools that failed or were too slow: their visitors are left out of both stretches. */
  trafficIssues: WorkspaceTrafficIssue[]
  /** Monthly recurring revenue now, across every Stripe account; null = no Stripe or it couldn't be read. */
  mrr: number | null
  /** What it was when these days began. */
  previousMrr: number | null
  /** Paying subscribers now, and when these days began. */
  subscribers: number | null
  previousSubscribers: number | null
  /** Different people who paid in these days, and in as many days before; null = no Stripe or unreadable. */
  customers: number | null
  previousCustomers: number | null
}

export type JourneyStep = 'traffic' | 'signup_event' | 'stripe'

export interface OverviewJourneyResponse extends OverviewProviderHealth {
  visitors: number | null
  /** Times the signup event fired; can be more than `visitors` (see `fetchJourney`). */
  signups: number | null
  /** People who paid for the first time in these days. */
  customers: number | null
  signupEvent: string | null
  /** Not set up: nothing connected, or no signup event picked. */
  missing: JourneyStep[]
  /** Set up, but couldn't be read this time. */
  failed: JourneyStep[]
}

export interface OverviewTopCustomer {
  id: string
  /** Their name, else their email, else "Unnamed customer". */
  name: string
  email: string | null
  /** Paid in these days, in major units. */
  paid: number
}

export interface OverviewSubscriptionsResponse {
  connected: boolean
  /** Right now, per month, in major units. */
  mrr: number | null
  /** When these days began, at today's prices. */
  previousMrr: number | null
  subscribers: number | null
  /** Subscriptions cancelled in these days. */
  cancelled: number | null
  currency: string | null
  topCustomers: OverviewTopCustomer[]
}

export interface OverviewBestDaysResponse {
  days: { date: string; revenue: number }[]
  currency: string | null
}

export interface OverviewInsight {
  id: string
  projectId: string
  /** `source` also covers a project's visitors as a whole. */
  kind: 'revenue' | 'source' | 'campaign' | 'error'
  direction: 'up' | 'down' | null
  title: string
  detail: string
  /** Asked to the agent on click. */
  question: string
}

export interface OverviewInsightsResponse {
  insights: OverviewInsight[]
}
