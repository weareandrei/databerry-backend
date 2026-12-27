import type { SourceBucketRow as GASourceRow } from '../../google-analytics/google-analytics-data.client'
import { normalizeSource } from '../source-normalization'
import type {
Bucket,
BucketSourceMap,
OverviewBucket,
OverviewChartResponse,
OverviewProviderStatus,
TrafficProvider,
} from '../overview-types'
import { healthFields } from '../provider-call'

/**
 * Assign GA source rows (keyed by gaKey) into the bucket grid.
 * When `providerType === 'posthog'`, interpret `bucketKey` using PostHog formats instead.
 *
 * Keying rule (must mirror `fetchSources`):
 *   - Known integrations (`x`, `google`, `reddit`, …) use the
 *     normalized key verbatim.
 *   - The `'other'` catch-all is re-keyed PER DOMAIN as
 *     `other:<lowercased-raw-source>` so each unknown referrer
 *     becomes its own segment instead of being summed into a single
 *     opaque "other" bar.
 *
 * Why this matters: the frontend's `assignChartColors` ranks
 * source keys by total value to pick the red→orange→yellow palette
 * (biggest = red). If every unknown collapsed into one `'other'`
 * key, the chart would compare `'other'` (= sum of every unknown
 * domain) against individual brand keys like `'x'` — and end up
 * showing `x.com` as red while the actual biggest source (e.g.
 * `tinylaunch.com`, hiding inside the merged `'other'` totals)
 * rendered as a generic grey segment. The sources panel already
 * re-keys per domain (see `fetchSources`), so the panel + chart
 * disagreed about which source deserved which colour.
 *
 * The `'unset'` key (for GA's `(not set)` / PostHog `Not set`
 * sentinels) is deliberately NOT split per domain — those are all
 * "we don't know where this came from", and lumping them under a
 * single row matches `normalizeSource`'s own contract.
 */
export function assignSourceRows(
  buckets: Pick<Bucket, 'gaKey' | 'phHourlyKey' | 'phDailyKey'>[],
  totals: number[],
  sources: Map<string, { label: string; color: string; value: number }>[],
  rows: GASourceRow[],
  providerType: 'ga' | 'posthog' = 'ga',
): void {
  const keyIndex = new Map<string, number>()
  for (let i = 0; i < buckets.length; i++) {
    if (providerType === 'ga') {
      keyIndex.set(buckets[i].gaKey, i)
    } else {
      // Posthog bucket rows can arrive in either format — index both
      if (buckets[i].phHourlyKey) keyIndex.set(buckets[i].phHourlyKey, i)
      keyIndex.set(buckets[i].phDailyKey, i)
    }
  }

  for (const r of rows) {
    const idx = keyIndex.get(r.bucketKey)
    if (idx === undefined) continue
    const n = normalizeSource(r.source)
    // Per-domain split for the `other` catch-all (see docstring).
    const groupKey =
      n.key === 'other'
        ? `other:${(r.source ?? '').trim().toLowerCase() || 'other'}`
        : n.key
    totals[idx] += r.value
    const existing = sources[idx].get(groupKey)
    if (existing) existing.value += r.value
    else sources[idx].set(groupKey, { label: n.label, color: n.color, value: r.value })
  }
}

/**
 * Assign per-bucket rows with no source breakdown into a single "Total" segment.
 */
export function assignFlatRows(
  buckets: Bucket[],
  totals: number[],
  sources: Map<string, { label: string; color: string; value: number }>[],
  rows: { bucketKey: string; value: number }[],
  label: string,
): void {
  const keyIndex = new Map<string, number>()
  for (let i = 0; i < buckets.length; i++) {
    keyIndex.set(buckets[i].gaKey, i)
    if (buckets[i].phHourlyKey) keyIndex.set(buckets[i].phHourlyKey, i)
    keyIndex.set(buckets[i].phDailyKey, i)
  }

  for (const r of rows) {
    const idx = keyIndex.get(r.bucketKey)
    if (idx === undefined) continue
    totals[idx] += r.value
    const existing = sources[idx].get('total')
    if (existing) existing.value += r.value
    else sources[idx].set('total', { label, color: '#4f46e5', value: r.value })
  }
}

/** Final assembly: stitch the bucket grid + accumulators into the
 *  response shape the controller returns. Pure transform — no I/O. */
export function buildChartResponse(args: {
  buckets: Bucket[]
  byBucketTotal: number[]
  byBucketSources: BucketSourceMap[]
  bySecondary: (number | null)[]
  totalSecondary: number | null
  /** When set, replaces the summed primary total (see the deduped
   *  unique-visitor note in `fetchChart`). `null`/`undefined` →
   *  fall back to the bar sum. */
  totalPrimaryOverride?: number | null
  primaryUnavailable: boolean
  secondaryUnavailable: boolean
  provider: TrafficProvider | null
  trafficStatus: OverviewProviderStatus | null
}): OverviewChartResponse {
  const { buckets, byBucketTotal, byBucketSources, bySecondary, totalSecondary, totalPrimaryOverride, primaryUnavailable, secondaryUnavailable, provider, trafficStatus } = args
  const outBuckets: OverviewBucket[] = buckets.map((b, i) => ({
    label: b.label,
    total: byBucketTotal[i],
    bySource: Array.from(byBucketSources[i].entries())
      .map(([key, v]) => ({ source: key, label: v.label, color: v.color, value: v.value }))
      .sort((a, b) => b.value - a.value),
    secondary: bySecondary[i],
  }))
  const totalPrimary = totalPrimaryOverride ?? byBucketTotal.reduce((a, b) => a + b, 0)
  return {
    buckets: outBuckets,
    totalPrimary,
    totalSecondary,
    primaryUnavailable: primaryUnavailable || undefined,
    secondaryUnavailable: secondaryUnavailable || undefined,
    trafficProvider: provider?.type ?? null,
    ...(provider ? healthFields(provider, trafficStatus) : {}),
  }
}
