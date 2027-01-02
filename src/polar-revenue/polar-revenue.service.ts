import { Injectable, Logger } from '@nestjs/common'
import { createPolar } from '@polar-sh/sdk/2026-10'
import { decryptForUser, isEncrypted } from '../common/crypto/encryption'
import { SupabaseService } from '../supabase/supabase.service'

/**
 * Polar (polar.sh) as a revenue source: a user pastes an organization
 * access token with read access, and their orders and subscriptions are
 * read live from Polar's API (nothing is copied into our tables). Not to be
 * confused with `billing/polar.ts`, which is how users pay Foxpanel.
 *
 * Amounts are in minor units (cents), like Stripe's stored charges.
 */

export type PolarClient = ReturnType<typeof createPolar>

export interface PolarCharge {
  amount: number
  created: string
  currency: string
  /** Prefixed so it can never match a Stripe customer id. */
  customerId: string | null
  customerName: string | null
  customerEmail: string | null
}

export interface PolarSubscriptionTotals {
  mrrCents: number
  previousMrrCents: number
  subscribers: number
  previousSubscribers: number
  cancelled: number
  currency: string | null
}

/** Statuses that count as paying now. */
const RUNNING = new Set(['active', 'trialing', 'past_due'])
const PAGE = 100
/** Reading a big shop page by page takes time; enough for a small business. */
const MAX_PAGES = 30
const CACHE_MS = 5 * 60_000

export function polarClientFor(accessToken: string): PolarClient {
  return createPolar({ accessToken, environment: 'production', timeout: 20, eventQueue: null })
}

/**
 * The organization an access token belongs to; throws a user-readable
 * error when Polar rejects the token. Organization tokens see only their
 * own organization.
 */
export async function resolvePolarOrganization(
  accessToken: string,
): Promise<{ id: string; name: string }> {
  try {
    const res = await polarClientFor(accessToken).organizations.list({ limit: 1 })
    const org = res.items[0]
    if (!org) throw new Error('This token has no organization. Create it under your organization’s settings.')
    return { id: org.id, name: org.name }
  } catch (err) {
    const status = (err as { statusCode?: number }).statusCode
    if (status === 401 || status === 403) {
      throw new Error(
        "Polar didn't accept this token. Create an organization access token in Polar → Settings → Developers, with read access to orders, subscriptions and organizations.",
      )
    }
    throw err
  }
}

/** Monthly value of a subscription, in its currency's minor units. */
function monthlyCents(amount: number, interval: string, count: number): number {
  const n = Math.max(1, count || 1)
  switch (interval) {
    case 'year':
      return amount / (12 * n)
    case 'week':
      return (amount * 52) / (12 * n)
    case 'day':
      return (amount * 365) / (12 * n)
    default:
      return amount / n
  }
}

/** The most common currency in a list of amounts (no conversion: others are left out). */
function primaryCurrency(rows: { currency: string; amount: number }[]): string | null {
  const totals = new Map<string, number>()
  for (const r of rows) totals.set(r.currency, (totals.get(r.currency) ?? 0) + Math.abs(r.amount) + 1)
  return [...totals].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null
}

/** Thrown errors keep Polar's HTTP status as `status`, which connection health reads. */
function withStatus(err: unknown): unknown {
  const status = (err as { statusCode?: number } | null)?.statusCode
  if (typeof status === 'number' && err && typeof err === 'object') {
    Object.assign(err, { status })
  }
  return err
}

@Injectable()
export class PolarRevenueService {
  private readonly logger = new Logger(PolarRevenueService.name)
  private readonly cache = new Map<string, { at: number; value: Promise<unknown> }>()

  constructor(private readonly supabaseService: SupabaseService) {}

  /** The connection's client and organization, or null when the row is gone. */
  private async clientFor(connectionId: string): Promise<{ client: PolarClient; orgId: string } | null> {
    const { data, error } = await this.supabaseService
      .getClient()
      .from('connections_polar')
      .select('access_token, organization_id, connections!inner(user_id)')
      .eq('connection_id', connectionId)
      .maybeSingle()
    if (error) throw new Error(`Polar credentials lookup failed: ${error.message}`)
    if (!data) return null
    const parent = (Array.isArray(data.connections) ? data.connections[0] : data.connections) as
      | { user_id?: string }
      | undefined
    const userId = parent?.user_id
    if (!userId) return null
    const raw = data.access_token as string
    const token = isEncrypted(raw) ? decryptForUser(raw, userId) : raw
    return { client: polarClientFor(token), orgId: data.organization_id as string }
  }

  private cached<T>(key: string, load: () => Promise<T>): Promise<T> {
    const hit = this.cache.get(key)
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.value as Promise<T>
    const value = load()
    this.cache.set(key, { at: Date.now(), value })
    // A failure isn't kept: the next read tries again.
    value.catch(() => this.cache.delete(key))
    if (this.cache.size > 500) this.cache.delete(this.cache.keys().next().value!)
    return value
  }

  /** Paid orders created in [from, to), net of refunds, in the main currency. */
  charges(connectionId: string, from: Date, to: Date): Promise<{ rows: PolarCharge[]; currency: string | null }> {
    return this.cached(`orders:${connectionId}:${from.toISOString()}:${to.toISOString()}`, async () => {
      const found = await this.clientFor(connectionId)
      if (!found) return { rows: [], currency: null }
      const { client, orgId } = found
      const rows: PolarCharge[] = []
      try {
        for (let page = 1; page <= MAX_PAGES; page++) {
          const res = await client.orders.list({
            organization_id: orgId,
            status: ['paid', 'partially_refunded', 'refunded'],
            created_after: from.toISOString(),
            created_before: to.toISOString(),
            sorting: ['-created_at'],
            page,
            limit: PAGE,
          })
          for (const o of res.items) {
            const amount = o.total_amount - (o.refunded_amount ?? 0)
            if (amount <= 0) continue
            rows.push({
              amount,
              created: o.created_at,
              currency: o.currency.toLowerCase(),
              customerId: o.customer_id ? `polar:${o.customer_id}` : null,
              customerName: o.customer?.name || o.billing_name || null,
              customerEmail: o.customer?.email || null,
            })
          }
          if (page >= res.pagination.max_page) break
          if (page === MAX_PAGES) this.logger.warn(`Polar ${connectionId}: stopped at ${MAX_PAGES * PAGE} orders`)
        }
      } catch (err) {
        throw withStatus(err)
      }
      const currency = primaryCurrency(rows)
      return { rows: rows.filter(r => r.currency === currency), currency }
    })
  }

  /** Monthly recurring revenue now and at `start`, subscribers, and cancellations in [start, end). */
  subscriptionTotals(connectionId: string, start: Date, end: Date): Promise<PolarSubscriptionTotals | null> {
    return this.cached(`subs:${connectionId}:${start.toISOString()}:${end.toISOString()}`, async () => {
      const found = await this.clientFor(connectionId)
      if (!found) return null
      const { client, orgId } = found
      const subs: {
        status: string
        started: number
        cancelledAt: number | null
        endedAt: number | null
        monthly: number
        currency: string
      }[] = []
      try {
        for (let page = 1; page <= MAX_PAGES; page++) {
          const res = await client.subscriptions.list({ organization_id: orgId, page, limit: PAGE })
          for (const s of res.items) {
            subs.push({
              status: s.status,
              started: Date.parse(s.started_at ?? s.created_at),
              cancelledAt: s.canceled_at ? Date.parse(s.canceled_at) : null,
              endedAt: s.ended_at ? Date.parse(s.ended_at) : null,
              monthly: monthlyCents(s.amount, s.recurring_interval, s.recurring_interval_count),
              currency: s.currency.toLowerCase(),
            })
          }
          if (page >= res.pagination.max_page) break
        }
      } catch (err) {
        throw withStatus(err)
      }
      const currency = primaryCurrency(subs.map(s => ({ currency: s.currency, amount: s.monthly })))
      const mine = subs.filter(s => s.currency === currency)
      const running = mine.filter(s => RUNNING.has(s.status))
      // Running at `start`: started before it and not ended by then.
      const before = mine.filter(s => s.started < start.getTime() && (s.endedAt === null || s.endedAt >= start.getTime()))
      const cancelled = mine.filter(
        s => s.cancelledAt !== null && s.cancelledAt >= start.getTime() && s.cancelledAt < end.getTime(),
      )
      const sum = (xs: typeof mine) => Math.round(xs.reduce((n, s) => n + s.monthly, 0))
      return {
        mrrCents: sum(running),
        previousMrrCents: sum(before),
        subscribers: running.length,
        previousSubscribers: before.length,
        cancelled: cancelled.length,
        currency,
      }
    })
  }

  /** One cheap read, for Project health: throws when Polar can't be reached with this token. */
  async check(connectionId: string): Promise<'ok' | 'missing'> {
    const found = await this.clientFor(connectionId)
    if (!found) return 'missing'
    try {
      await found.client.orders.list({ organization_id: found.orgId, limit: 1 })
      return 'ok'
    } catch (err) {
      throw withStatus(err)
    }
  }
}
