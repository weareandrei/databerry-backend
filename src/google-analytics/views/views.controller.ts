import { Controller, Get, Query, Req, UseGuards } from '@nestjs/common'
import { SupabaseAuthGuard } from '../../auth/supabase-auth.guard'
import { GoogleAnalyticsViewsService } from './views.service'
import { parseBucketSize } from '../../common/validation/bucket-size'
import type { AuthenticatedRequest } from '../../common/types'

@UseGuards(SupabaseAuthGuard)
@Controller('google-analytics/views')
export class GoogleAnalyticsViewsController {
  constructor(private readonly gaViewsService: GoogleAnalyticsViewsService) {}

  @Get('live-value')
  async getLiveValue(
    @Query('connectionId') connectionId: string,
    @Query('viewType') viewType: string,
    @Query('dateFrom') dateFrom: string | undefined,
    @Query('dateTo') dateTo: string | undefined,
    @Query('tz') tz: string | undefined,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.gaViewsService.fetchLiveValue(
      connectionId,
      viewType,
      req.authUser.id,
      dateFrom,
      dateTo,
      tz,
    )
  }

  /**
   * Time-series for `ga_users_today` / `ga_sessions_today` /
   * `ga_pageviews_today` views in chart mode (`config.displayMode === 'chart'`).
   * Mirrors `/stripe/views/chart-data` shape — `{ points: ChartPoint[] }`.
   */
  @Get('chart-data')
  async getChartData(
    @Query('connectionId') connectionId: string,
    @Query('viewType') viewType: string,
    @Query('dateFrom') dateFrom: string | undefined,
    @Query('dateTo') dateTo: string | undefined,
    @Query('mode') mode: 'daily' | 'weekly' | 'monthly' | undefined,
    @Query('tz') tz: string | undefined,
    @Query('bucketSize') bucketSize: string | undefined,
    @Req() req: AuthenticatedRequest,
  ) {
    const size = parseBucketSize(bucketSize)
    // A day by the hour is the old `daily` mode.
    return this.gaViewsService.fetchChartData(
      connectionId,
      viewType,
      req.authUser.id,
      dateFrom,
      dateTo,
      size === 'hour' ? 'daily' : mode,
      tz,
      size === 'hour' ? undefined : size,
    )
  }
}
