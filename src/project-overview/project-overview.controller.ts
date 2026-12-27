import { BadRequestException, Controller, Get, Query, Req, UseGuards } from '@nestjs/common'
import { SupabaseAuthGuard } from '../auth/supabase-auth.guard'
import {
  ProjectOverviewService,
  type OverviewMode,
  type PrimaryMetric,
  type SecondaryMetric,
} from './project-overview.service'
import { COMPARE_PERIODS, daysInPeriod, type ComparePeriod, type Period } from '../common/periods'
import { validTzOrUtc } from '../common/tz'
import type { AuthenticatedRequest } from '../common/types'
import { parseBucketSize } from '../common/validation/bucket-size'
import { OVERVIEW_NUMBER_METRICS, type OverviewNumberMetric } from './overview-types'

/** A year, and a year before it to compare with: as much as PostHog lets us read. */
const MAX_RANGE_DAYS = 366

/** Both dates, the right way round. The format is checked by `QueryParamsPipe`. */
function requireRange(dateFrom: string | undefined, dateTo: string | undefined): Period {
  if (!dateFrom || !dateTo) throw new BadRequestException('dateFrom and dateTo are required')
  if (dateFrom > dateTo) throw new BadRequestException('dateFrom must not be after dateTo')
  const range = { from: dateFrom, to: dateTo }
  if (daysInPeriod(range) > MAX_RANGE_DAYS) {
    throw new BadRequestException(`The range can't be longer than ${MAX_RANGE_DAYS} days`)
  }
  return range
}

const PRIMARY_METRICS: readonly PrimaryMetric[] = ['visitors', 'pageviews', 'conversions', 'revenue']
const SECONDARY_METRICS: readonly NonNullable<SecondaryMetric>[] = [
  'conversion_rate',
  'bounce_rate',
  'avg_session_sec',
  'revenue',
]
const MODES: readonly OverviewMode[] = ['daily', 'weekly', 'monthly']

/** One of `allowed`, else a 400 — an unknown metric used to fall through to another one's numbers. */
function oneOf<T extends string>(name: string, value: string | undefined, allowed: readonly T[]): T {
  const found = allowed.find(a => a === value)
  if (!found) throw new BadRequestException(`${name}: must be one of ${allowed.join(', ')}`)
  return found
}

/** `?period=week`: what the range was picked as, for what it's compared with. Optional. */
function parsePeriod(value: string | undefined): ComparePeriod | undefined {
  return value ? oneOf('period', value, COMPARE_PERIODS) : undefined
}

/** `?metrics=visitors,revenue`; all of them when it isn't given. */
function parseNumberMetrics(value: string | undefined): readonly OverviewNumberMetric[] {
  if (!value) return OVERVIEW_NUMBER_METRICS
  return value.split(',').map(name => {
    const metric = OVERVIEW_NUMBER_METRICS.find(m => m === name.trim())
    if (!metric) {
      throw new BadRequestException(`metrics: must be any of ${OVERVIEW_NUMBER_METRICS.join(', ')}`)
    }
    return metric
  })
}

@UseGuards(SupabaseAuthGuard)
@Controller('project-overview')
export class ProjectOverviewController {
  constructor(private readonly service: ProjectOverviewService) {}

  @Get('workspace-totals')
  async workspaceTotals(
    @Query('dateFrom') dateFrom: string,
    @Query('dateTo') dateTo: string,
    @Query('tz') tz: string | undefined,
    @Query('withPrevious') withPrevious: string | undefined,
    @Query('period') period: string | undefined,
    @Req() req: AuthenticatedRequest,
  ) {
    const range = requireRange(dateFrom, dateTo)
    if (withPrevious === 'true') {
      return this.service.fetchWorkspaceTotalsWithPrevious(
        req.authUser.id,
        range,
        validTzOrUtc(tz),
        parsePeriod(period),
      )
    }
    return this.service.fetchWorkspaceTotals(
      req.authUser.id,
      range.from,
      range.to,
      validTzOrUtc(tz),
    )
  }

  @Get('chart')
  async chart(
    @Query('projectId') projectId: string,
    @Query('dateFrom') dateFrom: string,
    @Query('dateTo') dateTo: string,
    @Query('mode') mode: string | undefined,
    @Query('primaryMetric') primaryMetric: string | undefined,
    @Query('secondaryMetric') secondaryMetric: string | undefined,
    @Query('tz') tz: string | undefined,
    @Query('bucketSize') bucketSize: string | undefined,
    @Req() req: AuthenticatedRequest,
  ) {
    const primary = oneOf('primaryMetric', primaryMetric, PRIMARY_METRICS)
    const normalizedSecondary: SecondaryMetric =
      !secondaryMetric || secondaryMetric === 'null' || secondaryMetric === 'none'
        ? null
        : oneOf('secondaryMetric', secondaryMetric, SECONDARY_METRICS)
    const range = requireRange(dateFrom, dateTo)
    // `bucketSize` draws hours of one day, or whole days, weeks or months; `mode` is then ignored.
    const size = parseBucketSize(bucketSize)
    if (size === 'hour') {
      return this.service.fetchHourChart(
        req.authUser.id,
        projectId,
        range.from,
        primary,
        normalizedSecondary,
        validTzOrUtc(tz),
      )
    }
    if (size) {
      return this.service.fetchPeriodChart(
        req.authUser.id,
        projectId,
        range,
        size,
        primary,
        normalizedSecondary,
        validTzOrUtc(tz),
      )
    }

    return this.service.fetchChart(
      req.authUser.id,
      projectId,
      range.from,
      range.to,
      oneOf('mode', mode, MODES),
      primary,
      normalizedSecondary,
      validTzOrUtc(tz),
    )
  }

  @Get('numbers')
  async numbers(
    @Query('projectId') projectId: string,
    @Query('dateFrom') dateFrom: string,
    @Query('dateTo') dateTo: string,
    @Query('metrics') metrics: string | undefined,
    @Query('tz') tz: string | undefined,
    @Query('period') period: string | undefined,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.service.fetchNumbers(
      req.authUser.id,
      projectId,
      requireRange(dateFrom, dateTo),
      parseNumberMetrics(metrics),
      validTzOrUtc(tz),
      parsePeriod(period),
    )
  }

  @Get('journey')
  async journey(
    @Query('projectId') projectId: string,
    @Query('dateFrom') dateFrom: string,
    @Query('dateTo') dateTo: string,
    @Query('tz') tz: string | undefined,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.service.fetchJourney(
      req.authUser.id,
      projectId,
      requireRange(dateFrom, dateTo),
      validTzOrUtc(tz),
    )
  }

  @Get('subscriptions')
  async subscriptions(
    @Query('projectId') projectId: string,
    @Query('dateFrom') dateFrom: string,
    @Query('dateTo') dateTo: string,
    @Query('tz') tz: string | undefined,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.service.fetchSubscriptions(
      req.authUser.id,
      projectId,
      requireRange(dateFrom, dateTo),
      validTzOrUtc(tz),
    )
  }

  @Get('best-days')
  async bestDays(
    @Query('projectId') projectId: string,
    @Query('dateFrom') dateFrom: string,
    @Query('dateTo') dateTo: string,
    @Query('limit') limit: string | undefined,
    @Query('tz') tz: string | undefined,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.service.fetchBestDays(
      req.authUser.id,
      projectId,
      requireRange(dateFrom, dateTo),
      limit ? Number(limit) : 3,
      validTzOrUtc(tz),
    )
  }

  /** Across all of the user's projects, so there's no `projectId`. */
  @Get('insights')
  async insights(
    @Query('dateFrom') dateFrom: string,
    @Query('dateTo') dateTo: string,
    @Query('tz') tz: string | undefined,
    @Query('period') period: string | undefined,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.service.fetchInsights(
      req.authUser.id,
      requireRange(dateFrom, dateTo),
      validTzOrUtc(tz),
      parsePeriod(period),
    )
  }

  @Get('sources')
  async sources(
    @Query('projectId') projectId: string,
    @Query('dateFrom') dateFrom: string,
    @Query('dateTo') dateTo: string,
    @Query('limit') limit: string | undefined,
    @Query('tz') tz: string | undefined,
    @Req() req: AuthenticatedRequest,
  ) {
    // Default 100 — the panel paginates client-side now, so we want to send
    // a generous batch in one go and let the UI flip pages locally rather
    // than re-fetching per page. 100 is the practical ceiling for a solo-
    // founder-scale project; beyond that, drilling into PostHog directly is
    // the right escape hatch.
    const n = limit ? parseInt(limit, 10) : 100
    const range = requireRange(dateFrom, dateTo)
    return this.service.fetchSources(
      req.authUser.id,
      projectId,
      range.from,
      range.to,
      isNaN(n) ? 100 : n,
      validTzOrUtc(tz),
    )
  }

  /**
   * Top pages by pageview count — the panel's "Pages" tab. Same
   * query-param surface as `sources`/`countries`.
   */
  @Get('pages')
  async pages(
    @Query('projectId') projectId: string,
    @Query('dateFrom') dateFrom: string,
    @Query('dateTo') dateTo: string,
    @Query('limit') limit: string | undefined,
    @Query('tz') tz: string | undefined,
    @Req() req: AuthenticatedRequest,
  ) {
    const n = limit ? parseInt(limit, 10) : 50
    const range = requireRange(dateFrom, dateTo)
    return this.service.fetchPages(
      req.authUser.id,
      projectId,
      range.from,
      range.to,
      isNaN(n) ? 50 : n,
      validTzOrUtc(tz),
    )
  }

  @Get('users')
  async users(
    @Query('projectId') projectId: string,
    @Query('dateFrom') dateFrom: string,
    @Query('dateTo') dateTo: string,
    @Query('limit') limit: string | undefined,
    @Query('tz') tz: string | undefined,
    @Req() req: AuthenticatedRequest,
  ) {
    const n = limit ? parseInt(limit, 10) : 100
    const range = requireRange(dateFrom, dateTo)
    return this.service.fetchUsers(
      req.authUser.id,
      projectId,
      range.from,
      range.to,
      isNaN(n) ? 100 : n,
      validTzOrUtc(tz),
    )
  }

  @Get('countries')
  async countries(
    @Query('projectId') projectId: string,
    @Query('dateFrom') dateFrom: string,
    @Query('dateTo') dateTo: string,
    @Query('limit') limit: string | undefined,
    @Query('tz') tz: string | undefined,
    @Req() req: AuthenticatedRequest,
  ) {
    const n = limit ? parseInt(limit, 10) : 50
    const range = requireRange(dateFrom, dateTo)
    return this.service.fetchCountries(
      req.authUser.id,
      projectId,
      range.from,
      range.to,
      isNaN(n) ? 50 : n,
      validTzOrUtc(tz),
    )
  }

  /** Ad spend, visitors and revenue per campaign — the Campaigns widget. */
  @Get('campaigns')
  async campaigns(
    @Query('projectId') projectId: string,
    @Query('dateFrom') dateFrom: string,
    @Query('dateTo') dateTo: string,
    @Query('tz') tz: string | undefined,
    @Req() req: AuthenticatedRequest,
  ) {
    const range = requireRange(dateFrom, dateTo)
    return this.service.fetchCampaigns(req.authUser.id, projectId, range.from, range.to, validTzOrUtc(tz))
  }

  @Get('conversion-events')
  async conversionEvents(
    @Query('connectionId') connectionId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.service.listConversionEvents(req.authUser.id, connectionId)
  }
}
