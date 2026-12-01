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
 *   - `other`         — anything else.
 */
export class SearchConsoleError extends Error {
  constructor(
    readonly kind: 'missing_scope' | 'api_disabled' | 'other',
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
  throw new SearchConsoleError('other', res.status, message)
}

export async function listSites(token: string): Promise<SearchConsoleSite[]> {
  const body = await call<{ siteEntry?: SearchConsoleSite[] }>(token, '/sites')
  return body.siteEntry ?? []
}

export async function queryTopSearches(
  token: string,
  siteUrl: string,
  startDate: string,
  endDate: string,
  rowLimit: number,
): Promise<SearchQueryRow[]> {
  const body = await call<{
    rows?: { keys: string[]; clicks: number; impressions: number; ctr: number; position: number }[]
  }>(token, `/sites/${encodeURIComponent(siteUrl)}/searchAnalytics/query`, {
    method: 'POST',
    body: JSON.stringify({
      startDate,
      endDate,
      dimensions: ['query'],
      rowLimit,
      // Include the last ~2 days Google hasn't finalised yet.
      dataState: 'all',
    }),
  })
  return (body.rows ?? []).map(r => ({
    query: r.keys[0] ?? '',
    clicks: r.clicks,
    impressions: r.impressions,
    ctr: r.ctr,
    position: r.position,
  }))
}
