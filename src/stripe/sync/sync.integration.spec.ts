/**
 * The Stripe sync end to end against a fake Stripe API (global `fetch`)
 * and an in-memory `StripeRepository`: paging, idempotency, restricted keys
 * missing a permission, revoked keys, rate limits, and account sizes from
 * empty to large.
 */
// Imported modules read it at load time; the fake key is never decrypted with.
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
import { Logger, UnauthorizedException } from '@nestjs/common'
import { classifyConnectionError, describeConnectionError } from '../../connections/connection-health'
import type { ConnectionsRepository } from '../../connections/connections.repository'
import type { ConnectionHealthService } from '../../connections/connection-health.service'
import type { StripeRepository } from '../stripe.repository'
import { StripeApiClient } from '../stripe-api.client'
import {
  ensureSyncedThrough,
  recordMissingPermissions,
  StripeMissingPermissionsError,
} from './ensure-synced.helper'
import { syncCharges } from './sync-range.helper'

const ACCT = 'acct_1'
const T0 = 1_760_000_000 // charge `created` base (unix s)

// ── fake Stripe ────────────────────────────────────────────────────────────

interface FakeStripe {
  charges: Record<string, unknown>[]
  customers: Record<string, unknown>[]
  subscriptions: Record<string, unknown>[]
  products: Record<string, unknown>[]
  /** Resources answered with 403 "required permissions". */
  denied: Set<string>
  /** Every key answered with 401. */
  revoked: boolean
  /** Answer the next N calls with 429. */
  rateLimitNext: number
  calls: string[]
}

function newStripe(): FakeStripe {
  return {
    charges: [],
    customers: [],
    subscriptions: [],
    products: [],
    denied: new Set(),
    revoked: false,
    rateLimitNext: 0,
    calls: [],
  }
}

function charge(i: number, over: Record<string, unknown> = {}) {
  return {
    id: `ch_${String(i).padStart(6, '0')}`,
    amount: 1000,
    amount_refunded: 0,
    currency: 'usd',
    status: 'succeeded',
    created: T0 + i,
    payment_intent: `pi_${i}`,
    invoice: null,
    customer: `cus_${i % 50}`,
    ...over,
  }
}

function respond(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

/** Stripe's list paging: newest first, `starting_after`, `limit`, `has_more`. */
function page(rows: Record<string, unknown>[], params: URLSearchParams) {
  let list = rows
  const gte = params.get('created[gte]')
  const lt = params.get('created[lt]')
  if (gte) list = list.filter(r => (r.created as number) >= Number(gte))
  if (lt) list = list.filter(r => (r.created as number) < Number(lt))
  list = [...list].sort((a, b) => (b.created as number) - (a.created as number))
  const after = params.get('starting_after')
  const start = after ? list.findIndex(r => r.id === after) + 1 : 0
  const limit = Number(params.get('limit') ?? 10)
  const data = list.slice(start, start + limit)
  return { object: 'list', data, has_more: start + limit < list.length }
}

function installFetch(stripe: FakeStripe) {
  global.fetch = jest.fn(async (input: string | URL | Request) => {
    const url = new URL(String(input))
    const path = url.pathname.replace('/v1/', '')
    const resource = path.split('/')[0]
    stripe.calls.push(path)
    if (stripe.rateLimitNext > 0) {
      stripe.rateLimitNext--
      return respond(429, { error: { message: 'Too many requests' } })
    }
    if (stripe.revoked) {
      return respond(401, { error: { message: 'Invalid API Key provided: rk_test_****1234' } })
    }
    if (stripe.denied.has(resource)) {
      return respond(403, {
        error: {
          message: `The provided key does not have the required permissions for this endpoint on account '${ACCT}'.`,
        },
      })
    }
    const lists: Record<string, Record<string, unknown>[]> = {
      charges: stripe.charges,
      customers: stripe.customers,
      subscriptions: stripe.subscriptions,
      products: stripe.products,
    }
    if (lists[resource] && path === resource) return respond(200, page(lists[resource], url.searchParams))
    if (resource === 'customers') {
      return respond(200, { id: path.split('/')[1], created: T0, email: null })
    }
    // invoice_payments / checkout sessions: nothing found → unattributed.
    if (resource === 'invoice_payments' || resource === 'checkout') {
      return respond(200, { object: 'list', data: [], has_more: false })
    }
    return respond(404, { error: { message: `No such route ${path}` } })
  }) as unknown as typeof fetch
}

// ── in-memory repositories ─────────────────────────────────────────────────

function newRepo(opts: { missingColumn?: boolean } = {}) {
  const db = {
    charges: new Map<string, Record<string, unknown>>(),
    lineItems: [] as Record<string, unknown>[],
    customers: new Map<string, Record<string, unknown>>(),
    subscriptions: new Map<string, Record<string, unknown>>(),
    products: new Map<string, Record<string, unknown>>(),
    account: { missing_permissions: [] as string[] } as Record<string, unknown>,
    customerChecks: [] as number[],
  }
  const ok = { error: null }
  const repo = {
    upsertCharges: jest.fn(async (rows: Record<string, unknown>[]) => {
      for (const r of rows) db.charges.set(r.id as string, r)
      return ok
    }),
    upsertCharge: jest.fn(async (r: Record<string, unknown>) => {
      db.charges.set(r.id as string, r)
      return ok
    }),
    findLineItemChargeIds: jest.fn(async (ids: string[]) => ({
      data: db.lineItems.filter(l => ids.includes(l.charge_id as string)).map(l => ({ charge_id: l.charge_id })),
      error: null,
    })),
    deleteLineItemsByChargeId: jest.fn(async (id: string) => {
      db.lineItems = db.lineItems.filter(l => l.charge_id !== id)
      return ok
    }),
    insertLineItems: jest.fn(async (rows: Record<string, unknown>[]) => {
      db.lineItems.push(...rows)
      return ok
    }),
    findCustomerIdsByAccount: jest.fn(async (_acct: string, ids: string[]) => {
      db.customerChecks.push(ids.length)
      // PostgREST puts `in` lists in the URL: a few hundred ids is too long.
      if (ids.length > 200) return { data: null, error: { message: 'URI too long' } }
      return { data: ids.filter(id => db.customers.has(id)).map(id => ({ id })), error: null }
    }),
    upsertCustomers: jest.fn(async (rows: Record<string, unknown>[]) => {
      for (const r of rows) db.customers.set(r.id as string, r)
      return ok
    }),
    upsertProducts: jest.fn(async (rows: Record<string, unknown>[]) => {
      for (const r of rows) db.products.set(r.id as string, r)
      return ok
    }),
    upsertSubscriptions: jest.fn(async (rows: Record<string, unknown>[]) => {
      for (const r of rows) db.subscriptions.set(r.id as string, r)
      return ok
    }),
    updateAccount: jest.fn(async (_id: string, update: Record<string, unknown>) => {
      if (opts.missingColumn && 'missing_permissions' in update) {
        return { error: { code: 'PGRST204', message: 'column missing' } }
      }
      Object.assign(db.account, update)
      return ok
    }),
    findMissingPermissions: jest.fn(async () =>
      opts.missingColumn
        ? { data: null, error: { code: '42703', message: 'column missing' } }
        : { data: { missing_permissions: db.account.missing_permissions }, error: null },
    ),
  }
  return { db, repo: repo as unknown as StripeRepository, mocks: repo }
}

function repos(stripeRepo: StripeRepository) {
  const connections = {
    getManualCredentialByAccount: jest.fn(async () => ({
      data: { api_key: 'rk_test_abcdefgh1234', connections: { user_id: 'u1' } },
    })),
    getOAuthCredentialByAccount: jest.fn(async () => ({ data: null })),
  } as unknown as ConnectionsRepository
  const health = { markStripeAccount: jest.fn(async (_id: string, _err?: unknown) => undefined) }
  return {
    all: { stripe: stripeRepo, connections, health: health as unknown as ConnectionHealthService },
    health,
  }
}

const FULL = { includeProducts: true, includeCustomers: true, includeSubscriptions: true }

beforeAll(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
})

// ── tests ──────────────────────────────────────────────────────────────────

describe('syncCharges', () => {
  let stripe: FakeStripe
  beforeEach(() => {
    stripe = newStripe()
    installFetch(stripe)
  })

  it('empty account (just connected): no rows, no errors', async () => {
    const { repo, mocks } = newRepo()
    const n = await syncCharges(repo, ACCT, new StripeApiClient('rk_test_x'), T0, T0 + 1000)
    expect(n).toBe(0)
    expect(mocks.upsertCharges).not.toHaveBeenCalled()
  })

  it('pages through every charge and stores each once, one upsert per page', async () => {
    stripe.charges = Array.from({ length: 250 }, (_, i) => charge(i))
    const { db, repo, mocks } = newRepo()
    const n = await syncCharges(repo, ACCT, new StripeApiClient('rk_test_x'), T0, T0 + 1000)
    expect(n).toBe(250)
    expect(db.charges.size).toBe(250)
    expect(mocks.upsertCharges).toHaveBeenCalledTimes(3)
    expect(stripe.calls.filter(c => c === 'charges')).toHaveLength(3)
  })

  it('is idempotent: a second run over the same window changes nothing', async () => {
    stripe.charges = Array.from({ length: 120 }, (_, i) => charge(i))
    const { db, repo } = newRepo()
    const client = new StripeApiClient('rk_test_x')
    await syncCharges(repo, ACCT, client, T0, T0 + 1000)
    const first = JSON.stringify([...db.charges.entries()])
    await syncCharges(repo, ACCT, client, T0, T0 + 1000)
    expect(JSON.stringify([...db.charges.entries()])).toBe(first)
  })

  it('stores refunds and statuses as Stripe reports them (revenue reads succeeded only)', async () => {
    stripe.charges = [
      charge(1, { amount_refunded: 1000 }),
      charge(2, { status: 'failed' }),
      charge(3, { status: 'pending', customer: null }),
    ]
    const { db, repo } = newRepo()
    await syncCharges(repo, ACCT, new StripeApiClient('rk_test_x'), T0, T0 + 1000)
    expect(db.charges.get('ch_000001')).toMatchObject({ amount: 1000, amount_refunded: 1000 })
    expect(db.charges.get('ch_000002')).toMatchObject({ status: 'failed' })
    expect(db.charges.get('ch_000003')).toMatchObject({ customer_id: null })
  })

  it('does not spend Stripe calls attributing failed charges or ones already attributed', async () => {
    stripe.charges = [charge(1), charge(2, { status: 'failed' })]
    const { db, repo } = newRepo()
    db.lineItems.push({ charge_id: 'ch_000001', product_id: 'prod_1' })
    await syncCharges(repo, ACCT, new StripeApiClient('rk_test_x'), T0, T0 + 1000)
    expect(stripe.calls.filter(c => c !== 'charges' && !c.startsWith('customers'))).toEqual([])
  })

  it('stops asking for invoices once the key turns out not to have Invoices read', async () => {
    stripe.charges = Array.from({ length: 30 }, (_, i) => charge(i))
    stripe.denied.add('invoice_payments')
    stripe.denied.add('checkout')
    const denied = new Set<string>()
    const { repo } = newRepo()
    await syncCharges(repo, ACCT, new StripeApiClient('rk_test_x'), T0, T0 + 1000, undefined, denied)
    expect(denied).toEqual(new Set(['invoice_payments', 'checkout']))
    expect(stripe.calls.filter(c => c === 'invoice_payments')).toHaveLength(1)
    expect(stripe.calls.filter(c => c === 'checkout/sessions')).toHaveLength(1)
  })

  it('fills missing customers in chunks small enough for the URL (hundreds of customers)', async () => {
    stripe.charges = Array.from({ length: 450 }, (_, i) => charge(i, { customer: `cus_${i}` }))
    const { db, repo } = newRepo()
    await syncCharges(repo, ACCT, new StripeApiClient('rk_test_x'), T0, T0 + 1000)
    expect(Math.max(...db.customerChecks)).toBeLessThanOrEqual(150)
    expect(db.customers.size).toBe(450)
  })

  it('survives a burst of rate limits mid-sync', async () => {
    jest.useFakeTimers()
    try {
      stripe.charges = Array.from({ length: 150 }, (_, i) => charge(i))
      stripe.rateLimitNext = 2
      const { db, repo } = newRepo()
      const run = syncCharges(repo, ACCT, new StripeApiClient('rk_test_x'), T0, T0 + 1000)
      await jest.advanceTimersByTimeAsync(60_000)
      await expect(run).resolves.toBe(150)
      expect(db.charges.size).toBe(150)
    } finally {
      jest.useRealTimers()
    }
  })

  it('large account: cost stays per page once charges are attributed (reconcile of ~5k charges)', async () => {
    stripe.charges = Array.from({ length: 5000 }, (_, i) => charge(i, { customer: `cus_${i % 40}` }))
    const { db, repo, mocks } = newRepo()
    for (const c of stripe.charges) db.lineItems.push({ charge_id: c.id, product_id: 'prod_1' })
    for (let i = 0; i < 40; i++) db.customers.set(`cus_${i}`, { id: `cus_${i}` })
    await syncCharges(repo, ACCT, new StripeApiClient('rk_test_x'), T0, T0 + 10_000)
    expect(stripe.calls).toHaveLength(50) // the 50 list pages, nothing per charge
    expect(mocks.upsertCharges).toHaveBeenCalledTimes(50)
    expect(mocks.findLineItemChargeIds).toHaveBeenCalledTimes(50)
  })
})

describe('ensureSyncedThrough', () => {
  let stripe: FakeStripe
  beforeEach(() => {
    stripe = newStripe()
    installFetch(stripe)
    stripe.charges = [charge(1), charge(2)]
    stripe.subscriptions = [
      {
        id: 'sub_1',
        customer: 'cus_1',
        status: 'active',
        currency: 'usd',
        created: T0,
        canceled_at: null,
        current_period_end: null,
        items: { data: [] },
      },
    ]
    stripe.products = [{ id: 'prod_1', name: 'Pro', active: true, created: T0 }]
  })

  it('full sync: stores everything, moves last_synced_at to the window end, marks healthy', async () => {
    const { db, repo } = newRepo()
    const { all, health } = repos(repo)
    const result = await ensureSyncedThrough(all, ACCT, T0, T0 + 1000, FULL)
    expect(result).toMatchObject({ chargeCount: 2, productCount: 1, subCount: 1, missingPermissions: [] })
    expect(db.account.last_synced_at).toBe(new Date((T0 + 1000) * 1000).toISOString())
    expect(health.markStripeAccount).toHaveBeenCalledWith(ACCT, undefined)
  })

  it('restricted key without Subscriptions read: stores the rest, says which permission to add', async () => {
    stripe.denied.add('subscriptions')
    const { db, repo } = newRepo()
    const { all, health } = repos(repo)
    const result = await ensureSyncedThrough(all, ACCT, T0, T0 + 1000, FULL)

    expect(db.charges.size).toBe(2)
    expect(db.products.size).toBe(1)
    expect(result.subCount).toBeUndefined()
    expect(result.missingPermissions).toEqual(['subscriptions'])
    expect(db.account.missing_permissions).toEqual(['subscriptions'])
    expect(db.account.last_synced_at).toBeDefined()

    const err = health.markStripeAccount.mock.calls[0][1] as unknown
    expect(err).toBeInstanceOf(StripeMissingPermissionsError)
    expect(classifyConnectionError(err)).toBe('needs_setup')
    expect(describeConnectionError(err)).toContain('Read access to Subscriptions')
  })

  it('a later charges-only live sync keeps the needs_setup (no flip back to ok)', async () => {
    stripe.denied.add('subscriptions')
    const { repo } = newRepo()
    const { all, health } = repos(repo)
    await ensureSyncedThrough(all, ACCT, T0, T0 + 1000, FULL)
    health.markStripeAccount.mockClear()
    await ensureSyncedThrough(all, ACCT, T0, T0 + 1000, { triggeredBy: 'live' })
    expect(health.markStripeAccount.mock.calls[0][1]).toBeInstanceOf(StripeMissingPermissionsError)
  })

  it('once the permission is granted, the next sync that checks clears it', async () => {
    stripe.denied.add('subscriptions')
    const { db, repo } = newRepo()
    const { all, health } = repos(repo)
    await ensureSyncedThrough(all, ACCT, T0, T0 + 1000, FULL)
    stripe.denied.clear()
    health.markStripeAccount.mockClear()
    await ensureSyncedThrough(all, ACCT, T0, T0 + 1000, { includeSubscriptions: true })
    expect(db.account.missing_permissions).toEqual([])
    expect(health.markStripeAccount).toHaveBeenCalledWith(ACCT, undefined)
  })

  it('missing Invoices / Checkout read is recorded but does not flag the connection', async () => {
    stripe.denied.add('invoice_payments')
    stripe.denied.add('checkout')
    const { db, repo } = newRepo()
    const { all, health } = repos(repo)
    await ensureSyncedThrough(all, ACCT, T0, T0 + 1000, FULL)
    expect(db.account.missing_permissions).toEqual(['checkout', 'invoice_payments'])
    expect(health.markStripeAccount).toHaveBeenCalledWith(ACCT, undefined)
  })

  it('no Charges read: fails, records it, marks needs_setup, leaves last_synced_at alone', async () => {
    stripe.denied.add('charges')
    const { db, repo } = newRepo()
    const { all, health } = repos(repo)
    await expect(ensureSyncedThrough(all, ACCT, T0, T0 + 1000, FULL)).rejects.toThrow()
    expect(db.account.missing_permissions).toEqual(['charges'])
    expect(db.account.last_synced_at).toBeUndefined()
    expect(classifyConnectionError(health.markStripeAccount.mock.calls[0][1])).toBe('needs_setup')
  })

  it('revoked key: fails and marks the connection needs_reauth', async () => {
    stripe.revoked = true
    const { db, repo } = newRepo()
    const { all, health } = repos(repo)
    await expect(ensureSyncedThrough(all, ACCT, T0, T0 + 1000, FULL)).rejects.toBeInstanceOf(
      UnauthorizedException,
    )
    expect(db.account.last_synced_at).toBeUndefined()
    expect(classifyConnectionError(health.markStripeAccount.mock.calls[0][1])).toBe('needs_reauth')
  })

  it('bumpLastSynced: false leaves last_synced_at for older backfill slices', async () => {
    const { db, repo } = newRepo()
    const { all } = repos(repo)
    await ensureSyncedThrough(all, ACCT, T0, T0 + 1000, { bumpLastSynced: false })
    expect(db.account.last_synced_at).toBeUndefined()
  })

  it('works before the missing_permissions column exists', async () => {
    stripe.denied.add('subscriptions')
    const { repo } = newRepo({ missingColumn: true })
    const { all, health } = repos(repo)
    const result = await ensureSyncedThrough(all, ACCT, T0, T0 + 1000, FULL)
    expect(result.missingPermissions).toEqual(['subscriptions'])
    expect(health.markStripeAccount.mock.calls[0][1]).toBeInstanceOf(StripeMissingPermissionsError)
  })
})

describe('recordMissingPermissions', () => {
  it('replaces what was checked and keeps the rest', async () => {
    const { db, repo } = newRepo()
    db.account.missing_permissions = ['subscriptions', 'invoices']
    await expect(recordMissingPermissions(repo, ACCT, ['charges'], [])).resolves.toEqual([
      'invoices',
      'subscriptions',
    ])
    await expect(
      recordMissingPermissions(repo, ACCT, ['subscriptions', 'products'], ['products']),
    ).resolves.toEqual(['invoices', 'products'])
    expect(db.account.missing_permissions).toEqual(['invoices', 'products'])
  })
})
