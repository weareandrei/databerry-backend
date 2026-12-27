import { Logger, NotFoundException } from '@nestjs/common'
import {
  ConnectionNeedsSetupException,
  IntegrationReauthRequiredException,
  IntegrationUpstreamException,
} from '../common/integration-errors'
import { fmtOp, fmtUpstreamFailure, truncate } from '../common/log-helpers'
import { chunk } from '../common/paginate'
import type { BucketGranularity } from '../common/types'

const DATA_BASE = 'https://analyticsdata.googleapis.com/v1beta'
const logger = new Logger('GoogleAnalyticsDataClient')
/** Date ranges GA accepts in one report. */
const GA_MAX_DATE_RANGES = 4
/** GA allows ten requests at once per property; leave room for the rest of the page. */
const GA_PARALLEL_REPORTS = 4
/**
 * Most rows GA returns for one request. Reports keyed by day × source or by
 * campaign grow with traffic (a year of a busy site is tens of thousands of
 * rows); a smaller cap would silently drop whole days from the chart.
 */
const GA_MAX_ROWS = 250_000

export type { BucketGranularity }

export interface SourceBucketRow {
  bucketKey: string
  source: string
  value: number
}

export interface GAPageRow {
  path: string
  pageviews: number
  visitors: number
}

export interface GACountryRow {
  /** ISO 3166-1 alpha-2, upper-case (GA's `countryId`). */
  countryCode: string
  countryName: string
  visitors: number
}

/** One campaign's row; `id` / `name` may be GA's `(not set)`. */
export interface GACampaignRow {
  id: string
  name: string
}

export interface GACampaignCosts {
  rows: (GACampaignRow & { cost: number; clicks: number })[]
  /** ISO code (upper-case) the costs are in — the requested one, or the property's. */
  currency: string | null
  /** The connected Google user isn't allowed to see cost data in this property. */
  restricted: boolean
}

type ReportRow = {
  dimensionValues?: { value: string }[]
  metricValues?: { value: string }[]
}

type Report = {
  rows?: ReportRow[]
  /** Rows the full answer has — more than `rows.length` when the limit cut it. */
  rowCount?: number
  metadata?: {
    currencyCode?: string
    schemaRestrictionResponse?: {
      activeMetricRestrictions?: { restrictedMetricTypes?: string[] }[]
    }
  }
}

function isServiceDisabledBody(body: string): boolean {
  return body.includes('SERVICE_DISABLED')
}

function extractActivationUrl(body: string): string | undefined {
  return body.match(/https:\/\/console\.developers\.google\.com\/apis\/api\/[^"\s]+/)?.[0]
}

/**
 * Authenticated HTTP client for the GA Data API. One instance per access
 * token + connection — never a Nest singleton.
 */
export class GoogleAnalyticsDataClient {
  constructor(
    private readonly accessToken: string,
    private readonly connectionId: string,
  ) {}

  async runReport(
    propertyId: string,
    body: Record<string, unknown>,
  ): Promise<Report> {
    const res = await fetch(`${DATA_BASE}/properties/${propertyId}:runReport`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    })
    if (!res.ok) await this.throwForResponse(res, 'GA Data API error')
    const report = (await res.json()) as Report
    const got = report.rows?.length ?? 0
    if (report.rowCount !== undefined && report.rowCount > got) {
      logger.warn(
        fmtOp('GA report cut at its row limit', {
          connectionId: this.connectionId,
          rows: got,
          rowCount: report.rowCount,
        }),
      )
    }
    return report
  }

  async runRealtimeReport(
    propertyId: string,
    body: Record<string, unknown>,
  ): Promise<{ rows?: ReportRow[] }> {
    const res = await fetch(`${DATA_BASE}/properties/${propertyId}:runRealtimeReport`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    })
    if (!res.ok) await this.throwForResponse(res, 'GA Realtime API error')
    return (await res.json()) as { rows?: ReportRow[] }
  }

  async fetchRealtimeActiveUsers(propertyId: string): Promise<string> {
    const data = await this.runRealtimeReport(propertyId, {
      metrics: [{ name: 'activeUsers' }],
    })
    return data.rows?.[0]?.metricValues?.[0]?.value ?? '0'
  }

  async fetchTodayMetric(
    propertyId: string,
    metricName: string,
    dateFrom = 'today',
    dateTo = dateFrom,
  ): Promise<string> {
    const data = await this.runReport(propertyId, {
      dateRanges: [{ startDate: dateFrom, endDate: dateTo }],
      metrics: [{ name: metricName }],
    })
    return data.rows?.[0]?.metricValues?.[0]?.value ?? '0'
  }

  async fetchSourcesByBucket(
    propertyId: string,
    dateFrom: string,
    dateTo: string,
    granularity: BucketGranularity,
  ): Promise<SourceBucketRow[]> {
    const timeDimension = granularity === 'hourly' ? 'dateHour' : 'date'
    const data = await this.runReport(propertyId, {
      dateRanges: [{ startDate: dateFrom, endDate: dateTo }],
      dimensions: [{ name: 'sessionSource' }, { name: timeDimension }],
      metrics: [{ name: 'totalUsers' }],
      limit: GA_MAX_ROWS,
    })
    return (data.rows ?? []).map(row => ({
      source: row.dimensionValues![0].value,
      bucketKey: row.dimensionValues![1].value,
      value: parseInt(row.metricValues![0].value, 10) || 0,
    }))
  }

  /**
   * Users per source over the whole range, counted once each. Adding up
   * `fetchSourcesByBucket`'s days would count a returning user once per day.
   */
  async fetchSourcesTotals(
    propertyId: string,
    dateFrom: string,
    dateTo: string,
  ): Promise<{ source: string; value: number }[]> {
    const data = await this.runReport(propertyId, {
      dateRanges: [{ startDate: dateFrom, endDate: dateTo }],
      dimensions: [{ name: 'sessionSource' }],
      metrics: [{ name: 'totalUsers' }],
      orderBys: [{ metric: { metricName: 'totalUsers' }, desc: true }],
      limit: 1000,
    })
    return (data.rows ?? []).map(row => ({
      source: row.dimensionValues![0].value,
      value: parseInt(row.metricValues![0].value, 10) || 0,
    }))
  }

  async fetchVisitorsTotal(
    propertyId: string,
    dateFrom: string,
    dateTo: string,
  ): Promise<number> {
    const data = await this.runReport(propertyId, {
      dateRanges: [{ startDate: dateFrom, endDate: dateTo }],
      metrics: [{ name: 'totalUsers' }],
    })
    return parseInt(data.rows?.[0]?.metricValues?.[0]?.value ?? '0', 10) || 0
  }

  async fetchPagesList(
    propertyId: string,
    dateFrom: string,
    dateTo: string,
    limit: number,
  ): Promise<GAPageRow[]> {
    const safeLimit = Math.max(1, Math.min(250, Math.floor(limit)))
    const data = await this.runReport(propertyId, {
      dateRanges: [{ startDate: dateFrom, endDate: dateTo }],
      dimensions: [{ name: 'pagePath' }],
      metrics: [{ name: 'screenPageViews' }, { name: 'totalUsers' }],
      orderBys: [{ metric: { metricName: 'screenPageViews' }, desc: true }],
      limit: safeLimit,
    })
    return (
      (data.rows ?? [])
        .map(row => ({
          path: row.dimensionValues![0].value,
          pageviews: parseInt(row.metricValues![0].value, 10) || 0,
          visitors: parseInt(row.metricValues![1].value, 10) || 0,
        }))
        // On busy sites GA lumps the long tail into one "(other)" row — not a page.
        .filter(row => row.path !== '(other)')
    )
  }

  /**
   * Visitors per country. `countryId` is GA4's ISO-3166 alpha-2 code — the
   * same code PostHog's `$geoip_country_code` gives — so flags render the
   * same whichever tool is connected. `(not set)` rows (no geo data) are
   * dropped.
   */
  async fetchCountriesList(
    propertyId: string,
    dateFrom: string,
    dateTo: string,
    limit: number,
  ): Promise<GACountryRow[]> {
    const safeLimit = Math.max(1, Math.min(250, Math.floor(limit)))
    const data = await this.runReport(propertyId, {
      dateRanges: [{ startDate: dateFrom, endDate: dateTo }],
      dimensions: [{ name: 'countryId' }, { name: 'country' }],
      metrics: [{ name: 'totalUsers' }],
      orderBys: [{ metric: { metricName: 'totalUsers' }, desc: true }],
      limit: safeLimit,
    })
    return (data.rows ?? [])
      .map(row => ({
        countryCode: (row.dimensionValues![0].value ?? '').toUpperCase(),
        countryName: row.dimensionValues![1].value ?? '',
        visitors: parseInt(row.metricValues![0].value, 10) || 0,
      }))
      .filter(row => /^[A-Z]{2}$/.test(row.countryCode))
  }

  /**
   * Ad spend and clicks per campaign. Filled by Google itself when the
   * property is linked to a Google Ads account (GA Admin → Google Ads
   * links), plus any cost data the user imports into GA; empty otherwise.
   * GA converts the costs to `currency` when one is given.
   */
  async fetchCampaignCosts(
    propertyId: string,
    dateFrom: string,
    dateTo: string,
    currency: string | null,
  ): Promise<GACampaignCosts> {
    const data = await this.runReport(propertyId, {
      dateRanges: [{ startDate: dateFrom, endDate: dateTo }],
      dimensions: [{ name: 'sessionCampaignId' }, { name: 'sessionCampaignName' }],
      metrics: [{ name: 'advertiserAdCost' }, { name: 'advertiserAdClicks' }],
      orderBys: [{ metric: { metricName: 'advertiserAdCost' }, desc: true }],
      ...(currency ? { currencyCode: currency.toUpperCase() } : {}),
      limit: GA_MAX_ROWS,
    })
    return {
      rows: (data.rows ?? [])
        .map(row => ({
          id: row.dimensionValues?.[0]?.value ?? '',
          name: row.dimensionValues?.[1]?.value ?? '',
          cost: parseFloat(row.metricValues?.[0]?.value ?? '0') || 0,
          clicks: parseInt(row.metricValues?.[1]?.value ?? '0', 10) || 0,
        }))
        // Every campaign with a session comes back; only ads have cost/clicks.
        .filter(row => row.cost > 0 || row.clicks > 0),
      currency: data.metadata?.currencyCode?.toUpperCase() ?? null,
      restricted:
        data.metadata?.schemaRestrictionResponse?.activeMetricRestrictions?.some(r =>
          r.restrictedMetricTypes?.includes('COST_DATA'),
        ) ?? false,
    }
  }

  /** Visitors per campaign, without GA's `(direct)` / `(organic)` / `(not set)` groups. */
  async fetchCampaignVisitors(
    propertyId: string,
    dateFrom: string,
    dateTo: string,
  ): Promise<(GACampaignRow & { medium: string; visitors: number })[]> {
    const data = await this.runReport(propertyId, {
      dateRanges: [{ startDate: dateFrom, endDate: dateTo }],
      dimensions: [
        { name: 'sessionCampaignId' },
        { name: 'sessionCampaignName' },
        { name: 'sessionMedium' },
      ],
      metrics: [{ name: 'totalUsers' }],
      orderBys: [{ metric: { metricName: 'totalUsers' }, desc: true }],
      limit: GA_MAX_ROWS,
    })
    return (data.rows ?? [])
      .map(row => ({
        id: row.dimensionValues?.[0]?.value ?? '',
        name: row.dimensionValues?.[1]?.value ?? '',
        medium: row.dimensionValues?.[2]?.value ?? '',
        visitors: parseInt(row.metricValues?.[0]?.value ?? '0', 10) || 0,
      }))
      .filter(row => row.name !== '' && !row.name.startsWith('('))
  }

  async fetchMetricByBucket(
    propertyId: string,
    metricName: string,
    dateFrom: string,
    dateTo: string,
    granularity: BucketGranularity,
  ): Promise<{ bucketKey: string; value: number }[]> {
    const timeDimension = granularity === 'hourly' ? 'dateHour' : 'date'
    const data = await this.runReport(propertyId, {
      dateRanges: [{ startDate: dateFrom, endDate: dateTo }],
      dimensions: [{ name: timeDimension }],
      metrics: [{ name: metricName }],
      limit: 10000,
    })
    return (data.rows ?? []).map(row => ({
      bucketKey: row.dimensionValues![0].value,
      value: parseFloat(row.metricValues![0].value) || 0,
    }))
  }

  /** Several metrics per day in one report, values in the order asked. */
  async fetchMetricsByDay(
    propertyId: string,
    metricNames: string[],
    dateFrom: string,
    dateTo: string,
  ): Promise<{ bucketKey: string; values: number[] }[]> {
    const data = await this.runReport(propertyId, {
      dateRanges: [{ startDate: dateFrom, endDate: dateTo }],
      dimensions: [{ name: 'date' }],
      metrics: metricNames.map(name => ({ name })),
      limit: 10000,
    })
    return (data.rows ?? []).map(row => ({
      bucketKey: row.dimensionValues?.[0]?.value ?? '',
      values: metricNames.map((_, i) => parseFloat(row.metricValues?.[i]?.value ?? '0') || 0),
    }))
  }

  /**
   * Distinct visitors of each period, in order. People can't be added up from
   * days, so each period is its own date range; GA takes four per report.
   *
   * With several ranges GA adds each row's range name as a dimension by
   * itself, and refuses the report when it's asked for. With one range there's
   * no name.
   */
  async fetchVisitorsByPeriod(
    propertyId: string,
    periods: { from: string; to: string }[],
  ): Promise<number[]> {
    const out = new Array<number>(periods.length).fill(0)
    const reports = chunk(
      periods.map((p, i) => ({ startDate: p.from, endDate: p.to, name: `p${i}` })),
      GA_MAX_DATE_RANGES,
    )
    for (const batch of chunk(reports, GA_PARALLEL_REPORTS)) {
      const results = await Promise.all(
        batch.map(dateRanges =>
          this.runReport(propertyId, {
            dateRanges,
            metrics: [{ name: 'totalUsers' }],
          }),
        ),
      )
      results.forEach((report, i) => {
        for (const row of report.rows ?? []) {
          const name = row.dimensionValues?.[0]?.value ?? batch[i][0].name
          const index = Number(name.slice(1))
          if (index in out) out[index] = parseInt(row.metricValues?.[0]?.value ?? '0', 10) || 0
        }
      })
    }
    return out
  }

  private async throwForResponse(res: Response, context: string): Promise<never> {
    const body = await res.text().catch(() => '')

    if (res.status === 403 && isServiceDisabledBody(body)) {
      const activationUrl = extractActivationUrl(body)
      logger.warn(
        fmtOp('GA Data API is disabled in the OAuth Cloud project', {
          connectionId: this.connectionId,
          context,
          ...(activationUrl ? { enableAt: activationUrl } : {}),
        }),
      )
      throw new IntegrationUpstreamException(
        'google_analytics',
        this.connectionId,
        `${context}: Data API not enabled. Enable at: ${activationUrl ?? 'https://console.cloud.google.com/apis/library/analyticsdata.googleapis.com'}`,
      )
    }

    logger.warn(fmtUpstreamFailure(context, res.status, body, { connectionId: this.connectionId }))
    // The sign-in still works but the selected property is gone (deleted, or
    // the user's access to it was removed). Reconnecting won't bring it back;
    // picking another property will.
    if (
      res.status === 404 ||
      (res.status === 403 && /sufficient permissions for this property/i.test(body))
    ) {
      throw new ConnectionNeedsSetupException(
        this.connectionId,
        'The selected GA4 property no longer exists or this Google account lost access to it. Select another property.',
      )
    }
    if (res.status === 429) {
      throw new IntegrationUpstreamException(
        'google_analytics',
        this.connectionId,
        `${context}: Google Analytics quota for this property is used up for now. Try again later.`,
      )
    }
    if (res.status === 401 || res.status === 403) {
      throw new IntegrationReauthRequiredException(
        'google_analytics',
        this.connectionId,
        `${context}: ${truncate(body, 200)}`,
      )
    }
    throw new IntegrationUpstreamException(
      'google_analytics',
      this.connectionId,
      `${context} (${res.status}): ${truncate(body, 200)}`,
    )
  }
}

/** Maps a GA view type to the GA Data API metric name. */
export function metricForViewType(viewType: string): string {
  switch (viewType) {
    case 'ga_users_today':
      return 'totalUsers'
    case 'ga_sessions_today':
      return 'sessions'
    case 'ga_pageviews_today':
      return 'screenPageViews'
    default:
      throw new NotFoundException(`Unknown GA view type: ${viewType}`)
  }
}
