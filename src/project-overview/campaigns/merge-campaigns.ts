import type { CampaignSignal } from '../../posthog/views/live/campaigns'

/**
 * Joins the three sides of a campaign — what it cost (Google Analytics), who
 * came (PostHog, or GA) and who paid (Stripe) — into one row per campaign.
 * Pure: all fetching happens in `campaigns-panel.ts`.
 *
 * The sides name campaigns differently: GA has Google's id and name, a URL
 * has whatever the advertiser put in `utm_campaign` (often the id, or the
 * name with dashes). `resolve` maps all of them onto the GA row when it can.
 * Ads from elsewhere (Meta, LinkedIn…) get a row of their own with no spend.
 *
 * Only ADS are campaigns here. A tagged link nobody paid for (a directory
 * listing, a newsletter) gets no row; payments from it count as "no campaign".
 */

export interface AdCost {
  id: string
  name: string
  cost: number
  clicks: number
}

export interface Payment {
  /** Person paying: their email, or an opaque id when we have none. */
  payer: string
  /** Major units (12.34). */
  amount: number
  /**
   * What PostHog knows about the payer: their campaign signal (possibly
   * empty = didn't come from a campaign), or null when PostHog doesn't know
   * them.
   */
  signal: CampaignSignal | null
}

export interface CampaignRow {
  key: string
  name: string
  /** null = an ad we have no costs for. */
  spend: number | null
  clicks: number | null
  /** null = visitors can't be counted (no working traffic tool). */
  visitors: number | null
  /** null = payments can't be matched to campaigns. */
  customers: number | null
  revenue: number | null
}

export interface PaymentGroup {
  customers: number
  revenue: number
}

export interface MergedCampaigns {
  campaigns: CampaignRow[]
  /** Payers PostHog knows who didn't come from an ad. */
  noCampaign: PaymentGroup
  /** Payers we couldn't find in PostHog — their campaign is unknown. */
  unlinked: PaymentGroup
}

/** Row for ad clicks that carry no campaign at all. */
export const UNTAGGED_ADS_KEY = 'google-ads-untagged'

const isPlaceholder = (s: string) => s === '' || s.startsWith('(')
const normalizeName = (s: string) =>
  s
    .toLowerCase()
    .replace(/[\s_\-+]+/g, ' ')
    .trim()

/** Sums of floats in currency units pick up binary dust (0.30000000000000004). */
const money = (n: number) => Math.round(n * 1000) / 1000

interface Acc {
  key: string
  name: string
  spend: number | null
  clicks: number | null
  visitors: number
  payers: Set<string>
  revenue: number
}

export function mergeCampaigns(input: {
  /** null = no costs available. */
  ads: AdCost[] | null
  /** null = no visitors available. */
  visitors: (CampaignSignal & { visitors: number })[] | null
  /** null = no payments available. */
  payments: Payment[] | null
}): MergedCampaigns {
  const rows = new Map<string, Acc>()
  const byId = new Map<string, Acc>()
  const byName = new Map<string, Acc>()

  const rowFor = (key: string, name: string): Acc => {
    let row = rows.get(key)
    if (!row) {
      row = { key, name, spend: null, clicks: null, visitors: 0, payers: new Set(), revenue: 0 }
      rows.set(key, row)
    }
    return row
  }

  // Costs first (highest spend first), so tags have something to land on.
  for (const ad of [...(input.ads ?? [])].sort((a, b) => b.cost - a.cost)) {
    const hasId = !isPlaceholder(ad.id)
    const hasName = !isPlaceholder(ad.name)
    const key = hasId
      ? `id:${ad.id}`
      : hasName
        ? `name:${normalizeName(ad.name)}`
        : UNTAGGED_ADS_KEY
    const row = rowFor(key, hasName ? ad.name : hasId ? `Campaign ${ad.id}` : UNTAGGED_NAME)
    row.spend = (row.spend ?? 0) + ad.cost
    row.clicks = (row.clicks ?? 0) + ad.clicks
    if (hasId && !byId.has(ad.id)) byId.set(ad.id, row)
    // Two campaigns sharing a name: the bigger spender keeps it.
    if (hasName && !byName.has(normalizeName(ad.name))) byName.set(normalizeName(ad.name), row)
  }

  const resolve = (s: CampaignSignal): Acc | null => {
    const utm = isPlaceholder(s.utm) ? '' : s.utm
    const gadId = isPlaceholder(s.gadId) ? '' : s.gadId
    const known =
      byId.get(gadId) ??
      byId.get(utm) ??
      byName.get(normalizeName(utm)) ??
      (utm ? rows.get(`name:${normalizeName(utm)}`) : undefined)
    if (known) return known
    if (!s.paid && !gadId) return null
    if (utm) return rowFor(`name:${normalizeName(utm)}`, utm)
    if (gadId) return rowFor(`id:${gadId}`, `Campaign ${gadId}`)
    return rowFor(UNTAGGED_ADS_KEY, UNTAGGED_NAME)
  }

  // Ad clicks first, so the same campaign's clicks that lost their ad marker
  // on the way find its row.
  for (const v of [...(input.visitors ?? [])].sort((a, b) => Number(b.paid) - Number(a.paid))) {
    const row = resolve(v)
    if (row) row.visitors += v.visitors
  }

  const noCampaign = { payers: new Set<string>(), revenue: 0 }
  const unlinked = { payers: new Set<string>(), revenue: 0 }
  const byPaid = (p: Payment) => Number(p.signal?.paid ?? false)
  for (const p of [...(input.payments ?? [])].sort((a, b) => byPaid(b) - byPaid(a))) {
    const target = p.signal === null ? unlinked : (resolve(p.signal) ?? noCampaign)
    target.payers.add(p.payer)
    target.revenue += p.amount
  }

  const campaigns = [...rows.values()]
    .map(
      (r): CampaignRow => ({
        key: r.key,
        name: r.name,
        spend: r.spend === null ? null : money(r.spend),
        clicks: r.clicks,
        visitors: input.visitors ? r.visitors : null,
        customers: input.payments ? r.payers.size : null,
        revenue: input.payments ? money(r.revenue) : null,
      }),
    )
    .sort(
      (a, b) =>
        (b.spend ?? 0) - (a.spend ?? 0) ||
        (b.revenue ?? 0) - (a.revenue ?? 0) ||
        (b.visitors ?? 0) - (a.visitors ?? 0) ||
        a.name.localeCompare(b.name),
    )

  const group = (g: { payers: Set<string>; revenue: number }): PaymentGroup => ({
    customers: g.payers.size,
    revenue: money(g.revenue),
  })
  return { campaigns, noCampaign: group(noCampaign), unlinked: group(unlinked) }
}

const UNTAGGED_NAME = 'Google Ads (campaign unknown)'
