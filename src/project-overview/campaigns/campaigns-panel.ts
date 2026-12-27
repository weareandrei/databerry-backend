import { classifyConnectionError } from '../../connections/connection-health'
import { GoogleAnalyticsAdminClient } from '../../google-analytics/google-analytics-admin.client'
import {
  fetchPosthogCampaignByEmail,
  fetchPosthogCampaignVisitors,
  isPaidMedium,
} from '../../posthog/views/live/campaigns'
import { minorUnits } from '../../stripe/views/currency'
import type { OverviewProviderStatus } from '../overview-types'
import { callProvider, type OverviewDeps } from '../provider-call'
import { fetchCustomerEmails } from '../revenue/first-time-customers'
import { fetchProjectCharges, type ProjectCharges } from '../revenue/project-charges'
import { gaClientFor } from '../traffic/ga-traffic'
import { requirePosthog } from '../traffic/posthog-traffic'
import {
  mergeCampaigns,
  type AdCost,
  type CampaignRow,
  type Payment,
  type PaymentGroup,
} from './merge-campaigns'

/** Rows sent to the widget; the totals cover every campaign. */
const MAX_ROWS = 200

/** State of one side of the table. */
export interface CampaignSourceState {
  connectionId: string | null
  /**
   * `not_connected` — nothing of this kind serves the project.
   * `restricted`    — (spend) the Google user may not see cost data.
   * `no_ads_link`   — (spend) the GA property isn't linked to Google Ads, so
   *                   GA has no cost to report (shown as "no data", not 0).
   * `unmatched`     — (revenue) none of the payers could be found in PostHog
   *                   (it doesn't identify people by email), so revenue
   *                   can't be split by campaign.
   * otherwise the outcome of the calls made for this response.
   */
  status: OverviewProviderStatus | 'not_connected' | 'restricted' | 'no_ads_link' | 'unmatched'
}

export interface OverviewCampaignsResponse {
  campaigns: CampaignRow[]
  /** `adRevenue` = revenue of the campaigns that have a spend (what `spend` returned). */
  totals: { spend: number | null; revenue: number | null; adRevenue: number | null }
  /** Payers who came some other way / whom we couldn't find in PostHog. */
  noCampaign: PaymentGroup | null
  unlinked: PaymentGroup | null
  /** ISO code, upper-case. The two differ only if GA ignored our request for Stripe's. */
  spendCurrency: string | null
  revenueCurrency: string | null
  sources: {
    spend: CampaignSourceState
    visitors: CampaignSourceState & { provider: 'posthog' | 'google_analytics' | null }
    revenue: CampaignSourceState
  }
}

/**
 * The Campaigns widget: per campaign, ad spend (GA ← linked Google Ads),
 * visitors (PostHog, else GA) and money brought in (stored Stripe charges,
 * attributed through the payer's email → their PostHog first-touch campaign).
 *
 * Each side fails on its own: a missing or broken source leaves its columns
 * empty and says why in `sources`, the rest still shows.
 */
export async function fetchCampaignsPanel(
  deps: OverviewDeps,
  userId: string,
  projectId: string,
  dateFrom: string,
  dateTo: string,
  tz: string,
): Promise<OverviewCampaignsResponse> {
  const [traffic, stripe] = await Promise.all([
    deps.scope.resolveProjectConnections(userId, projectId, 'traffic'),
    deps.scope.resolveProjectConnections(userId, projectId, 'revenue'),
  ])
  const ga = traffic.find(c => c.type === 'google_analytics')?.id ?? null
  const posthog = traffic.find(c => c.type === 'posthog')?.id ?? null

  // Revenue first: it decides the currency we ask GA to report spend in.
  const charges = await fetchProjectCharges(deps, stripe, dateFrom, dateTo, tz, ' (campaigns)')
  const revenueCurrency = charges?.currency?.toUpperCase() ?? null

  const [spend, visitors, payments] = await Promise.all([
    fetchSpend(deps, ga, dateFrom, dateTo, revenueCurrency),
    fetchVisitors(deps, posthog, ga, dateFrom, dateTo, tz),
    attributePayments(deps, posthog, charges),
  ])

  const merged = mergeCampaigns({
    ads: spend.ads,
    visitors: visitors.rows,
    payments: payments.rows,
  })

  const sum = (pick: (r: CampaignRow) => number | null) =>
    Math.round(merged.campaigns.reduce((acc, r) => acc + (pick(r) ?? 0), 0) * 1000) / 1000

  return {
    campaigns: merged.campaigns.slice(0, MAX_ROWS),
    totals: {
      spend: spend.ads ? sum(r => r.spend) : null,
      revenue: payments.rows ? sum(r => r.revenue) : null,
      adRevenue: payments.rows ? sum(r => (r.spend ? r.revenue : 0)) : null,
    },
    noCampaign: payments.rows ? merged.noCampaign : null,
    unlinked: payments.rows ? merged.unlinked : null,
    spendCurrency: spend.currency,
    revenueCurrency,
    sources: { spend: spend.state, visitors: visitors.state, revenue: payments.state },
  }
}

async function fetchSpend(
  deps: OverviewDeps,
  connectionId: string | null,
  dateFrom: string,
  dateTo: string,
  currency: string | null,
): Promise<{ ads: AdCost[] | null; currency: string | null; state: CampaignSourceState }> {
  const none = (status: CampaignSourceState['status']) => ({
    ads: null,
    currency: null,
    state: { connectionId, status },
  })
  if (!connectionId) return none('not_connected')

  try {
    const { client, propertyId } = await gaClientFor(deps.gaOAuthService, connectionId)
    const costs = await client.fetchCampaignCosts(propertyId, dateFrom, dateTo, currency)
    await deps.health.markOk(connectionId)
    if (costs.restricted) return none('restricted')
    // No cost at all: either no ads ran in the range, or GA can't know about
    // them. Only the second is worth explaining, and a spend of 0 would read
    // as "your ads were free" in the totals.
    if (costs.rows.length === 0) {
      const token = await deps.gaOAuthService.ensureFreshToken(connectionId)
      const linked = await new GoogleAnalyticsAdminClient(token).hasGoogleAdsLink(propertyId, {
        connectionId,
      })
      if (linked === false) return none('no_ads_link')
    }
    return { ads: costs.rows, currency: costs.currency, state: { connectionId, status: 'ok' } }
  } catch (err) {
    deps.logger.warn(`campaign costs failed (connection=${connectionId}): ${String(err)}`)
    // Dead credentials / no property picked concern the whole connection.
    // Anything else is about this one report — visitors may load fine, so
    // don't flag the connection as broken because of it.
    const kind = classifyConnectionError(err)
    if (kind !== 'error') await deps.health.markFailure(connectionId, err)
    return none(kind)
  }
}

async function fetchVisitors(
  deps: OverviewDeps,
  posthog: string | null,
  ga: string | null,
  dateFrom: string,
  dateTo: string,
  tz: string,
): Promise<{
  rows: { utm: string; gadId: string; paid: boolean; visitors: number }[] | null
  state: OverviewCampaignsResponse['sources']['visitors']
}> {
  const connectionId = posthog ?? ga
  if (!connectionId) {
    return { rows: null, state: { connectionId, provider: null, status: 'not_connected' } }
  }
  const res = await callProvider(deps, connectionId, async () => {
    if (posthog) {
      const client = await requirePosthog(deps.posthogCredentialsService, posthog)
      return fetchPosthogCampaignVisitors(client, dateFrom, dateTo, deps.logger, tz)
    }
    const { client, propertyId } = await gaClientFor(deps.gaOAuthService, connectionId)
    const rows = await client.fetchCampaignVisitors(propertyId, dateFrom, dateTo)
    return rows.map(r => ({
      utm: r.name,
      // GA also gives ids to campaigns that aren't ads, so the id proves nothing.
      gadId: isPaidMedium(r.medium) ? r.id : '',
      paid: isPaidMedium(r.medium),
      visitors: r.visitors,
    }))
  })
  return {
    rows: res.ok ? res.value : null,
    state: {
      connectionId,
      provider: posthog ? 'posthog' : 'google_analytics',
      status: res.ok ? 'ok' : res.status,
    },
  }
}

/**
 * Charge → customer → email → PostHog person → campaign. Without PostHog
 * nobody's campaign is known, so revenue can't be split at all.
 */
async function attributePayments(
  deps: OverviewDeps,
  posthog: string | null,
  charges: ProjectCharges | null,
): Promise<{ rows: Payment[] | null; state: CampaignSourceState }> {
  if (!charges) return { rows: null, state: { connectionId: null, status: 'not_connected' } }
  const connectionId = charges.connectionId
  // A partly loaded revenue total would look like a complete one.
  if (charges.failed) return { rows: null, state: { connectionId, status: 'error' } }
  if (!posthog) return { rows: null, state: { connectionId, status: 'ok' } }

  let emailOf: Map<string, string>
  try {
    emailOf = await fetchCustomerEmails(deps, [
      ...new Set(charges.rows.flatMap(c => c.customerId ?? [])),
    ])
  } catch (err) {
    deps.logger.warn(`campaign revenue: customer lookup failed: ${String(err)}`)
    return { rows: null, state: { connectionId, status: 'error' } }
  }

  const emails = [...new Set(emailOf.values())]
  let signals = new Map<string, Payment['signal']>()
  if (emails.length > 0) {
    const res = await callProvider(deps, posthog, async () =>
      fetchPosthogCampaignByEmail(
        await requirePosthog(deps.posthogCredentialsService, posthog),
        emails,
        deps.logger,
      ),
    )
    if (!res.ok) return { rows: null, state: { connectionId: posthog, status: res.status } }
    signals = res.value
  }
  // Nobody found: every campaign would show 0 revenue, which reads as
  // "these ads bring nothing" (and feeds the "ads lose money" insight).
  if (charges.rows.length > 0 && signals.size === 0) {
    return { rows: null, state: { connectionId: posthog, status: 'unmatched' } }
  }

  const divisor = minorUnits(charges.currency)
  const rows = charges.rows.map((c, i): Payment => {
    const email = c.customerId ? emailOf.get(c.customerId) : undefined
    return {
      // A charge with no customer is somebody, but we can't tell who.
      payer: email ?? c.customerId ?? `charge-${i}`,
      amount: c.amount / divisor,
      signal: (email && signals.get(email)) || null,
    }
  })
  return { rows, state: { connectionId, status: 'ok' } }
}
