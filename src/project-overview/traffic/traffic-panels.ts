import { fetchPosthogSourcesByBucket } from '../../posthog/views/live/sources'
import { fetchPosthogUsersList } from '../../posthog/views/live/users'
import { fetchPosthogCountriesList } from '../../posthog/views/live/countries'
import { fetchPosthogPagesList } from '../../posthog/views/live/pages'
import type { BucketGranularity } from '../../google-analytics/google-analytics-data.client'
import { normalizeSource } from '../source-normalization'
import type {
  OverviewCountriesResponse,
  OverviewCountry,
  OverviewPage,
  OverviewPagesResponse,
  OverviewSourcesResponse,
  OverviewUser,
  OverviewUsersResponse,
  TrafficProvider,
} from '../overview-types'
import { callProvider, healthFields, type OverviewDeps } from '../provider-call'
import { gaClientFor } from './ga-traffic'
import { requirePosthog } from './posthog-traffic'

/*
 * The overview panels (Sources / Users / Countries / Pages) for an
 * already-resolved traffic provider. `ProjectOverviewService` logs the
 * request and picks the provider (returning the `provider: null` empty
 * state itself), then hands over here.
 */

export async function fetchSourcesPanel(
  deps: OverviewDeps,
  provider: TrafficProvider,
  dateFrom: string,
  dateTo: string,
  limit: number,
  tz: string,
): Promise<OverviewSourcesResponse> {
  // Reuse the per-bucket fetchers; aggregate across buckets to a single source list.
  const gran: BucketGranularity = 'daily'
  const res = await callProvider(deps, provider.connectionId, async () => {
    if (provider.type === 'google_analytics') {
      const { client, propertyId } = await gaClientFor(deps.gaOAuthService, provider.connectionId)
      return client.fetchSourcesByBucket(propertyId, dateFrom, dateTo, gran)
    }
    // 'visitors' + the user's tz. The tz used to be omitted
    // (defaulted to UTC) while the CHART bucketed in the
    // user's tz — so the panel and chart could disagree on
    // which events belong to "today" and their totals never
    // reconciled near midnight-adjacent hours.
    return fetchPosthogSourcesByBucket(
      await requirePosthog(deps.posthogCredentialsService, provider.connectionId),
      dateFrom,
      dateTo,
      gran,
      deps.logger,
      tz,
      'visitors',
    )
  })
  if (!res.ok) {
    return { sources: [], provider: provider.type, ...healthFields(provider, res.status) }
  }
  const rows = res.value.map(r => ({ source: r.source, value: r.value }))

  // Group + normalise.
  //
  // Recognised brands (google, twitter/x, reddit, …) keep their single
  // bucket via `n.key`. Unrecognised referrers, however, would all
  // collapse onto `key = 'other'` — losing the actual domain that drove
  // the traffic. Re-key those by the raw domain so each unique
  // unknown-referrer gets its own row (e.g. `tinylaunch.com`,
  // `producthunt.com`). The frontend's `sourceStyle()` lookup already
  // falls through to the label for keys it doesn't recognise, so the
  // "other:<domain>" prefix needs no UI-side icon-map work.
  //
  // Truly missing referrers still hit the `direct` rule (it matches
  // empty / "(direct)" / "(none)"), so direct visits stay grouped under
  // a single "Direct" row — they're not split into per-row blanks.
  const byKey = new Map<string, { label: string; color: string; value: number }>()
  for (const r of rows) {
    const n = normalizeSource(r.source)
    const groupKey =
      n.key === 'other'
        ? `other:${(r.source ?? '').trim().toLowerCase() || 'other'}`
        : n.key
    const existing = byKey.get(groupKey)
    if (existing) existing.value += r.value
    else byKey.set(groupKey, { label: n.label, color: n.color, value: r.value })
  }

  const total = Array.from(byKey.values()).reduce((acc, v) => acc + v.value, 0)
  const sorted = Array.from(byKey.entries())
    .map(([source, v]) => ({
      source,
      label: v.label,
      color: v.color,
      visitors: v.value,
      share: total > 0 ? v.value / total : 0,
    }))
    .sort((a, b) => b.visitors - a.visitors)
    .slice(0, limit)

  return { sources: sorted, provider: provider.type, ...healthFields(provider, 'ok') }
}

/**
 * Per-user breakdown for the Users tab. Happy path = PostHog: one HogQL
 * query already aggregated at the person level. GA4 can expose similar
 * data via the `userPseudoId` dimension but session-duration and
 * first-source-per-user need non-trivial follow-up aggregations, so we
 * defer that and surface an empty response with `provider: 'google_analytics'`
 * so the frontend can show the right empty-state CTA.
 */
export async function fetchUsersPanel(
  deps: OverviewDeps,
  provider: TrafficProvider,
  dateFrom: string,
  dateTo: string,
  limit: number,
  tz: string,
): Promise<OverviewUsersResponse> {
  // GA is deliberately unsupported in this pass — frontend renders a
  // dedicated "requires PostHog" empty state instead of a generic one so
  // the user understands why the tab is empty. Not queried → no
  // `providerStatus`.
  if (provider.type === 'google_analytics') {
    return { users: [], provider: 'google_analytics', ...healthFields(provider, null) }
  }

  const res = await callProvider(deps, provider.connectionId, async () =>
    fetchPosthogUsersList(
      await requirePosthog(deps.posthogCredentialsService, provider.connectionId),
      dateFrom,
      dateTo,
      limit,
      deps.logger,
      tz,
    ),
  )
  if (!res.ok) {
    return { users: [], provider: 'posthog', ...healthFields(provider, res.status) }
  }
  const users: OverviewUser[] = res.value.map(r => {
    const n = normalizeSource(r.source)
    return {
      pseudoId: r.pseudoId,
      source: n.key,
      label: n.label,
      color: n.color,
      sessionSec: r.sessionSec,
      lastSeen: r.lastSeen,
    }
  })
  return { users, provider: 'posthog', ...healthFields(provider, 'ok') }
}

/**
 * Per-country visitor breakdown for the overview Countries tab, from
 * whichever traffic provider the project uses — GA (`countryId`) or
 * PostHog (`$geoip_country_code`); both give ISO-2 codes. `share` is
 * precomputed server-side so the panel doesn't have to recompute the
 * denominator on every render.
 */
export async function fetchCountriesPanel(
  deps: OverviewDeps,
  provider: TrafficProvider,
  dateFrom: string,
  dateTo: string,
  limit: number,
  tz: string,
): Promise<OverviewCountriesResponse> {
  const res = await callProvider(deps, provider.connectionId, async () => {
    if (provider.type === 'google_analytics') {
      const { client, propertyId } = await gaClientFor(deps.gaOAuthService, provider.connectionId)
      return client.fetchCountriesList(propertyId, dateFrom, dateTo, limit)
    }
    return fetchPosthogCountriesList(
      await requirePosthog(deps.posthogCredentialsService, provider.connectionId),
      dateFrom,
      dateTo,
      limit,
      deps.logger,
      tz,
    )
  })
  if (!res.ok) {
    return { countries: [], provider: provider.type, ...healthFields(provider, res.status) }
  }
  const rows = res.value

  const totalVisitors = rows.reduce((sum, r) => sum + r.visitors, 0)
  const countries: OverviewCountry[] = rows.map(r => ({
    countryCode: r.countryCode,
    countryName: r.countryName,
    visitors: r.visitors,
    share: totalVisitors > 0 ? r.visitors / totalVisitors : 0,
  }))
  return { countries, provider: provider.type, ...healthFields(provider, 'ok') }
}

/**
 * Top pages by pageview count — the overview panel's "Pages" tab.
 * `pageviews` is the headline (how many pages were viewed, no
 * matter by whom); `visitors` rides along so the row can show the
 * unique-people count too. `share` is pageview-based.
 */
export async function fetchPagesPanel(
  deps: OverviewDeps,
  provider: TrafficProvider,
  dateFrom: string,
  dateTo: string,
  limit: number,
  tz: string,
): Promise<OverviewPagesResponse> {
  const res = await callProvider(deps, provider.connectionId, async () => {
    if (provider.type === 'google_analytics') {
      const { client, propertyId } = await gaClientFor(deps.gaOAuthService, provider.connectionId)
      return client.fetchPagesList(propertyId, dateFrom, dateTo, limit)
    }
    return fetchPosthogPagesList(
      await requirePosthog(deps.posthogCredentialsService, provider.connectionId),
      dateFrom,
      dateTo,
      limit,
      deps.logger,
      tz,
    )
  })
  if (!res.ok) {
    return { pages: [], provider: provider.type, ...healthFields(provider, res.status) }
  }
  const rows = res.value

  const totalPageviews = rows.reduce((sum, r) => sum + r.pageviews, 0)
  const pages: OverviewPage[] = rows.map(r => ({
    path: r.path,
    pageviews: r.pageviews,
    visitors: r.visitors,
    share: totalPageviews > 0 ? r.pageviews / totalPageviews : 0,
  }))
  return { pages, provider: provider.type, ...healthFields(provider, 'ok') }
}
