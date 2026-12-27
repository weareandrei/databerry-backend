import { Logger } from '@nestjs/common'
import {
  fmtFailure,
  fmtOp,
  fmtUpstreamFailure,
  type LogContext,
} from '../common/log-helpers'

const ADMIN_BASE = 'https://analyticsadmin.googleapis.com/v1beta'
/** The Admin API's largest page. */
const PAGE_SIZE = 200
/** Stop paging somewhere — no real Google user sees this many accounts or properties. */
const MAX_PAGES = 25

export interface GAProperty {
  id: string
  name: string
  displayName: string
}

/**
 * Google refused to list the user's GA accounts, so we can't tell whether
 * they have any properties. Thrown instead of returning `[]` — an empty list
 * reads as "this Google account has no GA4 properties", which sends the user
 * off to create one when the real problem is a missing permission or an
 * outage.
 */
export class GoogleAnalyticsAdminError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`GA Admin API failed (${status})`)
    this.name = 'GoogleAnalyticsAdminError'
  }

  /** The token lacks the Analytics permission (the user unticked it on Google's consent screen). */
  get missingScope(): boolean {
    return this.status === 403 && /insufficient.*scope|SCOPE_INSUFFICIENT/i.test(this.body)
  }

  get serviceDisabled(): boolean {
    return this.status === 403 && this.body.includes('SERVICE_DISABLED')
  }
}

/**
 * Authenticated HTTP client for the GA Admin API. One instance per access
 * token — never a Nest singleton.
 */
export class GoogleAnalyticsAdminClient {
  private readonly logger = new Logger(GoogleAnalyticsAdminClient.name)

  constructor(private readonly accessToken: string) {}

  /**
   * Lists every GA4 property the bearer token has access to, across every
   * account and page (agencies easily have more than one page of accounts).
   *
   * Throws `GoogleAnalyticsAdminError` when the accounts themselves can't be
   * listed. A single account whose properties fail to load is logged and
   * skipped — the rest still show.
   */
  async listProperties(ctx: LogContext = {}): Promise<GAProperty[]> {
    const accounts = await this.listAll<{ name: string }>('/accounts', 'accounts', ctx)
    const all: GAProperty[] = []
    for (const account of accounts) {
      let props: { name: string; displayName: string }[]
      try {
        props = await this.listAll<{ name: string; displayName: string }>(
          `/properties?filter=${encodeURIComponent(`ancestor:${account.name}`)}`,
          'properties',
          { ...ctx, account: account.name },
        )
      } catch (err) {
        this.logger.warn(fmtFailure('list GA properties', err, { ...ctx, account: account.name }))
        continue
      }
      for (const p of props) {
        all.push({ id: p.name.split('/').pop()!, name: p.name, displayName: p.displayName })
      }
    }
    return all
  }

  /**
   * Whether the property is linked to a Google Ads account — without a link
   * GA has no ad cost to report. Null when we couldn't find out.
   */
  async hasGoogleAdsLink(propertyId: string, ctx: LogContext = {}): Promise<boolean | null> {
    try {
      const res = await fetch(`${ADMIN_BASE}/properties/${propertyId}/googleAdsLinks?pageSize=1`, {
        headers: { Authorization: `Bearer ${this.accessToken}` },
      })
      if (!res.ok) {
        const body = await res.text().catch(() => '')
        this.logger.warn(fmtUpstreamFailure('list Google Ads links', res.status, body, ctx))
        return null
      }
      const data = (await res.json()) as { googleAdsLinks?: unknown[] }
      return (data.googleAdsLinks ?? []).length > 0
    } catch (err) {
      this.logger.warn(fmtFailure('list Google Ads links', err, ctx))
      return null
    }
  }

  /** Every page of a list endpoint. Throws `GoogleAnalyticsAdminError` on a failed page. */
  private async listAll<T>(path: string, field: string, ctx: LogContext): Promise<T[]> {
    const out: T[] = []
    let pageToken: string | undefined
    for (let page = 0; page < MAX_PAGES; page++) {
      const url = new URL(`${ADMIN_BASE}${path}`)
      url.searchParams.set('pageSize', String(PAGE_SIZE))
      if (pageToken) url.searchParams.set('pageToken', pageToken)
      const res = await fetch(url, { headers: { Authorization: `Bearer ${this.accessToken}` } })
      if (!res.ok) {
        const body = await res.text().catch(() => '')
        this.logger.warn(fmtUpstreamFailure(`list GA ${field}`, res.status, body, ctx))
        const err = new GoogleAnalyticsAdminError(res.status, body)
        if (err.serviceDisabled) {
          const activationUrl = body.match(
            /https:\/\/console\.developers\.google\.com\/apis\/api\/[^"\s]+/,
          )?.[0]
          this.logger.warn(
            fmtOp('GA Admin API is disabled in the OAuth Cloud project', {
              ...ctx,
              ...(activationUrl ? { enableAt: activationUrl } : {}),
            }),
          )
        }
        throw err
      }
      const data = (await res.json()) as Record<string, unknown> & { nextPageToken?: string }
      out.push(...((data[field] as T[] | undefined) ?? []))
      pageToken = data.nextPageToken || undefined
      if (!pageToken) return out
    }
    this.logger.warn(fmtOp(`GA ${field} list cut at ${MAX_PAGES} pages`, ctx))
    return out
  }
}
