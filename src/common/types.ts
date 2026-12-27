/** Extends the Express Request with the user injected by SupabaseAuthGuard */
export interface AuthenticatedRequest {
  authUser: { id: string; email?: string }
}

/**
 * Chart/period granularity selected by the dashboard's date-mode
 * picker. The single source of truth for the union that used to be
 * re-declared per provider module (`ChartMode` in stripe/GA views,
 * `OverviewMode` in project-overview, …).
 */
export type ChartMode = 'daily' | 'weekly' | 'monthly'

/**
 * Bucket sizes for the per-provider "N per bucket" queries: daily
 * windows bucket by hour, anything longer buckets by day. Weekly /
 * monthly modes aggregate daily buckets via the shared chart grid.
 */
export type BucketGranularity = 'hourly' | 'daily'

/**
 * Width of a chart's columns when the request asks for it (`bucketSize`).
 * The grid is in `common/periods.ts`; without it `ChartMode` decides.
 */
export const BUCKET_SIZES = ['hour', 'day', 'week', 'month'] as const
export type BucketSize = (typeof BUCKET_SIZES)[number]
/** Columns of whole days: what the day / week / month grid builds. An hour goes through `mode: 'daily'`. */
export type DayBucketSize = Exclude<BucketSize, 'hour'>
