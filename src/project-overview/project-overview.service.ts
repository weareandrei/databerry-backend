import { BadGatewayException, Injectable, Logger, Optional } from '@nestjs/common'
import { PolarRevenueService } from '../polar-revenue/polar-revenue.service'
import { SupabaseService } from '../supabase/supabase.service'
import { ConnectionsRepository } from '../connections/connections.repository'
import { ConnectionHealthService } from '../connections/connection-health.service'
import { ConnectionScopeService, type ScopedConnection } from '../connections/connection-scope'
import { StripeRepository } from '../stripe/stripe.repository'
import { ProjectsRepository } from '../projects/projects.repository'
import { ProjectSettingsService } from '../project-settings/project-settings.service'
import { GoogleAnalyticsOAuthService } from '../google-analytics/connection/oauth'
import { SentryViewsService } from '../sentry/views/views.service'
import { ShortCache } from '../common/short-cache'
import type { ComparePeriod, Period } from '../common/periods'
import type { DayBucketSize } from '../common/types'
import { getPosthogCredentials, PosthogCredentialsService } from '../posthog/connection/credentials'
import { PosthogApiClient } from '../posthog/posthog-api.client'
import { listPosthogEventNames } from '../posthog/views/live/sources'
import type {
  BucketSourceMap,
  ChartFetchContext,
  OverviewBestDaysResponse,
  OverviewChartResponse,
  OverviewCountriesResponse,
  OverviewInsight,
  OverviewInsightsResponse,
  OverviewJourneyResponse,
  OverviewMode,
  OverviewNumberMetric,
  OverviewNumbersResponse,
  OverviewPagesResponse,
  OverviewSourcesResponse,
  OverviewSubscriptionsResponse,
  OverviewUsersResponse,
  PeriodFetchContext,
  PrimaryMetric,
  SecondaryMetric,
  TrafficProvider,
  WorkspaceTotals,
  WorkspaceTotalsWithPrevious,
} from './overview-types'
import { callProvider, type OverviewDeps } from './provider-call'
import { buildBuckets, granularity } from './chart/buckets'
import { buildChartResponse } from './chart/chart-assembly'
import { accumulatePrimaryMetric, accumulateSecondaryMetric } from './chart/chart-metrics'
import { fetchPeriodChart } from './chart/period-chart'
import { whyUnavailable } from './chart/unavailable-reason'
import { fetchInsights } from './insights/fetch-insights'
import { fetchJourney } from './journey'
import { fetchOverviewNumbers } from './numbers'
import { fetchBestDays } from './revenue/best-days'
import { fetchSubscriptions } from './revenue/subscriptions'
import { fetchVisitorsTotal } from './traffic/traffic-metrics'
import {
  fetchCountriesPanel,
  fetchPagesPanel,
  fetchSourcesPanel,
  fetchUsersPanel,
} from './traffic/traffic-panels'
import { fetchCampaignsPanel, type OverviewCampaignsResponse } from './campaigns/campaigns-panel'
import { fetchWorkspaceTotals, fetchWorkspaceTotalsWithPrevious } from './workspace-totals'

// The response / metric types live in `overview-types.ts`; re-exported so
// the controller (and anything else importing from the service) keeps its
// import surface.
export type {
  OverviewMode,
  PrimaryMetric,
  SecondaryMetric,
  TrafficProvider,
  OverviewProviderStatus,
  OverviewProviderHealth,
  OverviewBucket,
  OverviewChartResponse,
  OverviewSourcesResponse,
  OverviewUser,
  OverviewCountry,
  OverviewCountriesResponse,
  OverviewPage,
  OverviewPagesResponse,
  OverviewUsersResponse,
} from './overview-types'

/** Insights cost many calls and change slowly. */
const INSIGHTS_TTL_MS = 5 * 60_000

/**
 * Orchestrates the project overview endpoints. The heavy lifting lives
 * next door:
 *   - `chart/`      — bucket grid, metric accumulators, response assembly
 *   - `traffic/`    — GA / PostHog fetchers and the panel endpoints
 *   - `revenue/`    — Stripe revenue merged across connections
 *   - `campaigns/`  — ad spend, visitors and revenue per campaign
 *   - `insights/`   — what's worth knowing across all projects
 *   - `numbers.ts`, `journey.ts` — headline numbers, visitors → customers
 *   - `workspace-totals.ts` — hub-home greeting totals
 */
@Injectable()
export class ProjectOverviewService {
  private readonly logger = new Logger(ProjectOverviewService.name)
  private readonly deps: OverviewDeps
  private readonly insights = new ShortCache<OverviewInsight[]>(INSIGHTS_TTL_MS)

  constructor(
    private readonly supabaseService: SupabaseService,
    private readonly connectionsRepository: ConnectionsRepository,
    private readonly stripeRepository: StripeRepository,
    private readonly projectsRepository: ProjectsRepository,
    private readonly posthogCredentialsService: PosthogCredentialsService,
    private readonly projectSettingsService: ProjectSettingsService,
    private readonly gaOAuthService: GoogleAnalyticsOAuthService,
    private readonly health: ConnectionHealthService,
    private readonly scope: ConnectionScopeService,
    private readonly sentryViews: SentryViewsService,
    @Optional() private readonly polar?: PolarRevenueService,
  ) {
    this.deps = {
      logger: this.logger,
      health,
      gaOAuthService,
      posthogCredentialsService,
      connectionsRepository,
      stripeRepository,
      scope,
      polar,
    }
  }

  /**
   * The connection that provides traffic/sources for a user+project, or
   * null → frontend renders the "No analytics tool connected yet" empty
   * state. The rules (preferred connection, then project-scoped GA, then
   * project-scoped PostHog; Common only via the preference) live in
   * `connections/connection-scope.ts` — see 'traffic' there.
   * `preferred` is passed through when the caller already loaded it.
   */
  private async pickTrafficProvider(
    userId: string,
    projectId: string,
    preferred?: ScopedConnection | null,
  ): Promise<TrafficProvider | null> {
    const [first] = await this.scope.resolveProjectConnections(
      userId,
      projectId,
      'traffic',
      preferred,
    )
    if (!first) return null
    return { type: first.type as TrafficProvider['type'], connectionId: first.id }
  }

  /**
   * Orchestrates the chart fetch: prep buckets, pick the traffic
   * provider, accumulate the primary + secondary metrics into shared
   * arrays, build the response.
   *
   * The two `accumulate*` helpers carry most of the per-metric logic;
   * this function stays orchestration-focused so the lifecycle reads
   * top-down (provider → primary → secondary → response).
   */
  async fetchChart(
    userId: string,
    projectId: string,
    dateFrom: string,
    dateTo: string,
    mode: OverviewMode,
    primaryMetric: PrimaryMetric,
    secondaryMetric: SecondaryMetric,
    tz: string = 'UTC',
  ): Promise<OverviewChartResponse> {
    this.logger.log(
      `fetchChart  projectId=${projectId} ${mode} ${dateFrom}→${dateTo}  primary=${primaryMetric} secondary=${secondaryMetric ?? 'none'} tz=${tz}`,
    )

    const buckets = buildBuckets(mode, dateFrom, dateTo, tz)
    const gran = granularity(mode)
    const provider = await this.pickTrafficProvider(userId, projectId)
    const projectSettings = await this.projectSettingsService.get(projectId, userId)

    // GA4 Data API doesn't accept a per-query timezone — `dateHour` is rendered
    // in the *property's* configured timezone (GA Admin → Property settings).
    // If property tz === user tz, bars align like PostHog. Otherwise GA bars
    // in daily mode will be off by the offset between the two zones. Logged
    // here so the gap is observable in production. Full fix = switch to a
    // timestamp dimension + bucket on the backend (out of scope, see plan).
    if (tz !== 'UTC' && provider?.type === 'google_analytics') {
      this.logger.warn(
        `GA traffic with tz=${tz}: GA's dateHour is property-tz; chart may be misaligned if property tz !== user tz`,
      )
    }

    const ctx: ChartFetchContext = {
      userId,
      projectId,
      dateFrom,
      dateTo,
      gran,
      tz,
      provider,
      projectSettings,
      buckets,
      trafficStatus: null,
    }

    // Accumulators keyed by bucket index — mutated in place by the two
    // metric helpers below.
    const byBucketTotal: number[] = new Array(buckets.length).fill(0)
    const byBucketSources: BucketSourceMap[] = buckets.map(() => new Map())
    const bySecondary: (number | null)[] = new Array(buckets.length).fill(null)

    const { unavailable: primaryUnavailable } = await accumulatePrimaryMetric(
      this.deps,
      ctx,
      primaryMetric,
      byBucketTotal,
      byBucketSources,
    )
    const { unavailable: secondaryUnavailable, total: totalSecondary } =
      await accumulateSecondaryMetric(this.deps, ctx, secondaryMetric, bySecondary)

    // Unique-visitor totals must be DEDUPED across the whole range, not
    // summed from the per-bucket bars. The bars hold per-bucket distinct
    // people (a legit per-hour/day stat), but summing them double-counts
    // anyone active in multiple buckets — which is how the headline
    // "Visitors" total could read higher than the pageview count and
    // disagree with the (deduped) sources panel. Fetch the honest
    // range-wide distinct count and override the summed total. Only for
    // `visitors`; pageviews/conversions/revenue sum correctly.
    const totalPrimaryOverride =
      primaryMetric === 'visitors' && !primaryUnavailable
        ? await fetchVisitorsTotal(this.deps, ctx.provider, dateFrom, dateTo, tz, ctx)
        : undefined

    const hourly = gran === 'hourly'
    const [primaryReason, secondaryReason] = await Promise.all([
      primaryUnavailable ? whyUnavailable(this.deps, ctx, primaryMetric, hourly) : undefined,
      secondaryUnavailable && secondaryMetric
        ? whyUnavailable(this.deps, ctx, secondaryMetric, hourly)
        : undefined,
    ])

    return {
      ...buildChartResponse({
        buckets,
        byBucketTotal,
        byBucketSources,
        bySecondary,
        totalSecondary,
        totalPrimaryOverride,
        primaryUnavailable,
        secondaryUnavailable,
        provider,
        trafficStatus: ctx.trafficStatus,
      }),
      ...(primaryReason ? { primaryUnavailableReason: primaryReason } : {}),
      ...(secondaryReason ? { secondaryUnavailableReason: secondaryReason } : {}),
    }
  }

  /**
   * What the day / week / month fetchers need. Reading the settings first is
   * also the check that the project is the user's.
   */
  private async periodContext(
    userId: string,
    projectId: string,
    tz: string,
  ): Promise<PeriodFetchContext> {
    const projectSettings = await this.projectSettingsService.get(projectId, userId)
    const provider = await this.pickTrafficProvider(userId, projectId)
    return { userId, projectId, tz, provider, projectSettings, trafficStatus: null }
  }

  /** The chart with `bucketSize` instead of `mode` — see `fetchPeriodChart`. */
  async fetchPeriodChart(
    userId: string,
    projectId: string,
    range: Period,
    bucketSize: DayBucketSize,
    primaryMetric: PrimaryMetric,
    secondaryMetric: SecondaryMetric,
    tz: string,
  ): Promise<OverviewChartResponse> {
    this.logger.log(
      `fetchPeriodChart  projectId=${projectId} ${bucketSize} ${range.from}→${range.to}  primary=${primaryMetric} secondary=${secondaryMetric ?? 'none'} tz=${tz}`,
    )
    const ctx = await this.periodContext(userId, projectId, tz)
    return fetchPeriodChart(this.deps, ctx, range, bucketSize, primaryMetric, secondaryMetric)
  }

  /**
   * One day by the hour (`bucketSize=hour`): the `daily` mode's 24 columns,
   * with the hours still to come marked `future` and the current one
   * `partial`, like the day / week / month grid does with days.
   */
  async fetchHourChart(
    userId: string,
    projectId: string,
    day: string,
    primaryMetric: PrimaryMetric,
    secondaryMetric: SecondaryMetric,
    tz: string,
    now: Date = new Date(),
  ): Promise<OverviewChartResponse> {
    const chart = await this.fetchChart(userId, projectId, day, day, 'daily', primaryMetric, secondaryMetric, tz)
    // The same wall-clock hours the chart was built on (see `buildBuckets`).
    const hours = buildBuckets('daily', day, day, tz)
    return {
      ...chart,
      buckets: chart.buckets.map((b, h) => {
        const { start, end } = hours[h]
        if (start.getTime() > now.getTime()) return { ...b, total: 0, bySource: [], secondary: null, future: true as const }
        if (end.getTime() > now.getTime()) return { ...b, partial: true as const }
        return b
      }),
    }
  }

  /** Headline numbers next to the days before — see `numbers.ts`. */
  async fetchNumbers(
    userId: string,
    projectId: string,
    range: Period,
    metrics: readonly OverviewNumberMetric[],
    tz: string,
    period?: ComparePeriod,
  ): Promise<OverviewNumbersResponse> {
    this.logger.log(
      `fetchNumbers  projectId=${projectId} ${range.from}→${range.to}  ${metrics.join(',')} tz=${tz}`,
    )
    const ctx = await this.periodContext(userId, projectId, tz)
    return fetchOverviewNumbers(this.deps, ctx, range, metrics, period)
  }

  /** Visitors → signups → first-time customers — see `journey.ts`. */
  async fetchJourney(
    userId: string,
    projectId: string,
    range: Period,
    tz: string,
  ): Promise<OverviewJourneyResponse> {
    this.logger.log(`fetchJourney  projectId=${projectId} ${range.from}→${range.to} tz=${tz}`)
    const ctx = await this.periodContext(userId, projectId, tz)
    return fetchJourney(this.deps, ctx, range)
  }

  /** Monthly revenue, subscribers and best customers — see `revenue/subscriptions.ts`. */
  async fetchSubscriptions(
    userId: string,
    projectId: string,
    range: Period,
    tz: string,
  ): Promise<OverviewSubscriptionsResponse> {
    this.logger.log(`fetchSubscriptions  projectId=${projectId} ${range.from}→${range.to} tz=${tz}`)
    await this.projectSettingsService.get(projectId, userId)
    return fetchSubscriptions(this.deps, userId, projectId, range, tz)
  }

  /** The days with the most revenue — see `revenue/best-days.ts`. */
  async fetchBestDays(
    userId: string,
    projectId: string,
    range: Period,
    limit: number,
    tz: string,
  ): Promise<OverviewBestDaysResponse> {
    this.logger.log(`fetchBestDays  projectId=${projectId} ${range.from}→${range.to} tz=${tz}`)
    await this.projectSettingsService.get(projectId, userId)
    return fetchBestDays(this.deps, userId, projectId, range, limit, tz)
  }

  /** What's worth knowing across all projects — see `insights/`. Kept for a few minutes. */
  async fetchInsights(
    userId: string,
    range: Period,
    tz: string,
    period?: ComparePeriod,
  ): Promise<OverviewInsightsResponse> {
    const insights = await this.insights.get(
      [userId, range.from, range.to, tz, period ?? ''].join('|'),
      () => {
        this.logger.log(`fetchInsights  ${range.from}→${range.to} tz=${tz}`)
        return fetchInsights(
          this.deps,
          this.projectsRepository,
          this.sentryViews,
          userId,
          range,
          tz,
          period,
        )
      },
    )
    return { insights }
  }

  /** Workspace-level greeting totals for the hub home page — see `workspace-totals.ts`. */
  async fetchWorkspaceTotals(
    userId: string,
    dateFrom: string,
    dateTo: string,
    tz: string = 'UTC',
  ): Promise<WorkspaceTotals> {
    return fetchWorkspaceTotals(
      this.deps,
      this.projectsRepository,
      (u, p, preferred) => this.pickTrafficProvider(u, p, preferred),
      userId,
      dateFrom,
      dateTo,
      tz,
    )
  }

  /** The same, next to as many days before — see `comparisonPeriod`. */
  async fetchWorkspaceTotalsWithPrevious(
    userId: string,
    range: Period,
    tz: string,
    period?: ComparePeriod,
  ): Promise<WorkspaceTotalsWithPrevious> {
    return fetchWorkspaceTotalsWithPrevious(
      this.deps,
      this.projectsRepository,
      (u, p, preferred) => this.pickTrafficProvider(u, p, preferred),
      userId,
      range.from,
      range.to,
      tz,
      period,
    )
  }

  async fetchSources(
    userId: string,
    projectId: string,
    dateFrom: string,
    dateTo: string,
    limit = 10,
    tz: string = 'UTC',
  ): Promise<OverviewSourcesResponse> {
    this.logger.log(
      `\n  ► fetchSources  projectId=${projectId} ${dateFrom}→${dateTo}  limit=${limit} tz=${tz}`,
    )

    const provider = await this.pickTrafficProvider(userId, projectId)
    if (!provider) return { sources: [], provider: null }
    return fetchSourcesPanel(this.deps, provider, dateFrom, dateTo, limit, tz)
  }

  /** Per-user breakdown for the Users tab (PostHog only — see `fetchUsersPanel`). */
  async fetchUsers(
    userId: string,
    projectId: string,
    dateFrom: string,
    dateTo: string,
    limit = 100,
    tz: string = 'UTC',
  ): Promise<OverviewUsersResponse> {
    this.logger.log(
      `\n  ► fetchUsers   projectId=${projectId} ${dateFrom}→${dateTo}  limit=${limit} tz=${tz}`,
    )

    const provider = await this.pickTrafficProvider(userId, projectId)
    if (!provider) return { users: [], provider: null }
    return fetchUsersPanel(this.deps, provider, dateFrom, dateTo, limit, tz)
  }

  /** Per-country visitor breakdown for the Countries tab — see `fetchCountriesPanel`. */
  async fetchCountries(
    userId: string,
    projectId: string,
    dateFrom: string,
    dateTo: string,
    limit = 50,
    tz: string = 'UTC',
  ): Promise<OverviewCountriesResponse> {
    this.logger.log(
      `\n  ► fetchCountries  projectId=${projectId} ${dateFrom}→${dateTo}  limit=${limit} tz=${tz}`,
    )

    const provider = await this.pickTrafficProvider(userId, projectId)
    if (!provider) return { countries: [], provider: null }
    return fetchCountriesPanel(this.deps, provider, dateFrom, dateTo, limit, tz)
  }

  /** Top pages by pageview count for the Pages tab — see `fetchPagesPanel`. */
  async fetchPages(
    userId: string,
    projectId: string,
    dateFrom: string,
    dateTo: string,
    limit = 50,
    tz: string = 'UTC',
  ): Promise<OverviewPagesResponse> {
    this.logger.log(
      `\n  ► fetchPages  projectId=${projectId} ${dateFrom}→${dateTo}  limit=${limit} tz=${tz}`,
    )

    const provider = await this.pickTrafficProvider(userId, projectId)
    if (!provider) return { pages: [], provider: null }
    return fetchPagesPanel(this.deps, provider, dateFrom, dateTo, limit, tz)
  }

  /** Ad spend, visitors and revenue per campaign — see `fetchCampaignsPanel`. */
  async fetchCampaigns(
    userId: string,
    projectId: string,
    dateFrom: string,
    dateTo: string,
    tz: string = 'UTC',
  ): Promise<OverviewCampaignsResponse> {
    this.logger.log(`fetchCampaigns  projectId=${projectId} ${dateFrom}→${dateTo} tz=${tz}`)
    return fetchCampaignsPanel(this.deps, userId, projectId, dateFrom, dateTo, tz)
  }

  async listConversionEvents(
    userId: string,
    connectionId: string,
  ): Promise<{ events: { name: string }[] }> {
    // Verify ownership
    const { data: conn } = await this.connectionsRepository.findIdAndTypeByIdAndUserId(
      connectionId,
      userId,
    )
    if (!conn) return { events: [] }

    if (conn.type === 'posthog') {
      // A failure is an error, not "no events" — the picker says it
      // couldn't load them instead of claiming the project has none.
      const ph = await getPosthogCredentials(connectionId, this.posthogCredentialsService)
      if (!ph) throw new BadGatewayException('PostHog credentials are missing for this connection')
      const res = await callProvider(this.deps, connectionId, () =>
        listPosthogEventNames(new PosthogApiClient(ph), this.logger),
      )
      if (!res.ok) throw new BadGatewayException('Couldn’t load events from PostHog')
      return { events: res.value.map(name => ({ name })) }
    }

    // GA event names are a property — we don't enumerate them for now.
    // Users targeting GA can type their event name manually in settings (v2 enhancement).
    return { events: [] }
  }
}
