/**
 * Minimal Google Search Console (Webmasters v3) client — the two calls
 * the "Top Google searches" panel needs. Uses the Google Analytics
 * connection's OAuth token; that connection asks for the
 * `webmasters.readonly` scope alongside `analytics.readonly`.
 */

const BASE = 'https://www.googleapis.com/webmasters/v3'

export interface SearchConsoleSite {
  /** `sc-domain:example.com` (domain property) or `https://www.example.com/` (URL prefix). */
  siteUrl: string
  /** `siteOwner` | `siteFullUser` | `siteRestrictedUser` | `siteUnverifiedUser`. */
  permissionLevel: string
}

export interface SearchQueryRow {
  query: string
  clicks: number
  impressions: number
  /** 0..1 */
  ctr: number
  /** Average ranking position (1 = top). */
  position: number
}

/**
 * Why a Search Console call failed, as far as the panel cares:
 *   - `missing_scope` — the token predates the Search Console permission
 *     (connected before it was added); the user must reconnect Google.
 *   - `api_disabled`  — the Search Console API isn't enabled in the Google
 *     Cloud project that owns Databerry's OAuth client (operator setup).
 *   - `unauthorized`  — Google rejected the token (access revoked in the
 *     Google account); the user must reconnect.
 *   - `no_access`     — the token works but may not read this site (the
 *     user was removed from the Search Console property).
 *   - `other`         — anything else (quota, outage).
 */
export class SearchConsoleError extends Error {
  constructor(
    readonly kind: 'missing_scope' | 'api_disabled' | 'unauthorized' | 'no_access' | 'other',
    readonly status: number,
    message: string,
  ) {
    super(message)
    this.name = 'SearchConsoleError'
  }
}

async function call<T>(token: string, path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...init.headers,
    },
  })
  if (res.ok) return (await res.json()) as T

  const text = await res.text()
  let message = text.slice(0, 300)
  let reason = ''
  try {
    const body = JSON.parse(text) as {
      error?: { message?: string; status?: string; details?: { reason?: string }[] }
    }
    message = body.error?.message ?? message
    reason = body.error?.details?.map(d => d.reason).join(',') ?? ''
  } catch {
    // Non-JSON error body — keep the raw text.
  }
  if (res.status === 403 && /insufficient.*scope/i.test(message)) {
    throw new SearchConsoleError('missing_scope', res.status, message)
  }
  if (res.status === 403 && (/SERVICE_DISABLED/.test(reason) || /has not been used|is disabled/i.test(message))) {
    throw new SearchConsoleError('api_disabled', res.status, message)
  }
  if (res.status === 401) throw new SearchConsoleError('unauthorized', res.status, message)
  if (res.status === 403) throw new SearchConsoleError('no_access', res.status, message)
  throw new SearchConsoleError('other', res.status, message)
}

export async function listSites(token: string): Promise<SearchConsoleSite[]> {
  const body = await call<{ siteEntry?: SearchConsoleSite[] }>(token, '/sites')
  return body.siteEntry ?? []
}

/** Most queries fetched per request. Beyond this, `complete` is false. */
const MAX_QUERIES = 5000

interface AnalyticsRow {
  keys: string[]
  clicks: number
  impressions: number
  ctr: number
  position: number
}

interface AnalyticsResponse {
  rows?: AnalyticsRow[]
  metadata?: { first_incomplete_date?: string; firstIncompleteDate?: string }
}

function queryAnalytics(token: string, siteUrl: string, body: Record<string, unknown>) {
  return call<AnalyticsResponse>(
    token,
    `/sites/${encodeURIComponent(siteUrl)}/searchAnalytics/query`,
    // 'all' includes the last ~2 days Google hasn't finalised yet.
    { method: 'POST', body: JSON.stringify({ ...body, dataState: 'all' }) },
  )
}

/**
 * Every search Google names for the period, most shown first — the number the
 * list displays. (Google itself sorts by clicks and breaks ties arbitrarily,
 * which looks random on a site with few clicks.)
 */
export async function querySearches(
  token: string,
  siteUrl: string,
  startDate: string,
  endDate: string,
): Promise<{ rows: SearchQueryRow[]; complete: boolean }> {
  const body = await queryAnalytics(token, siteUrl, {
    startDate,
    endDate,
    dimensions: ['query'],
    rowLimit: MAX_QUERIES,
  })
  const rows = (body.rows ?? [])
    .map(r => ({
      query: r.keys[0] ?? '',
      clicks: r.clicks,
      impressions: r.impressions,
      ctr: r.ctr,
      position: r.position,
    }))
    .sort(
      (a, b) =>
        b.impressions - a.impressions || b.clicks - a.clicks || a.position - b.position,
    )
  return { rows, complete: rows.length < MAX_QUERIES }
}

export interface SearchTotals {
  clicks: number
  impressions: number
  /** Average position over every time the site was shown; null when it never was. */
  position: number | null
  /** First day (YYYY-MM-DD) Google is still counting; null when all are final. */
  incompleteFrom: string | null
}

/**
 * The period's real totals — including the rare searches Google counts but
 * never names. Asked per day, because only then does Google say which days
 * are still incomplete.
 */
export async function querySearchTotals(
  token: string,
  siteUrl: string,
  startDate: string,
  endDate: string,
): Promise<SearchTotals> {
  const body = await queryAnalytics(token, siteUrl, {
    startDate,
    endDate,
    dimensions: ['date'],
    rowLimit: 1000,
  })
  let clicks = 0
  let impressions = 0
  let weighted = 0
  for (const r of body.rows ?? []) {
    clicks += r.clicks
    impressions += r.impressions
    weighted += r.position * r.impressions
  }
  return {
    clicks,
    impressions,
    position: impressions > 0 ? weighted / impressions : null,
    incompleteFrom:
      body.metadata?.first_incomplete_date ?? body.metadata?.firstIncompleteDate ?? null,
  }
}
