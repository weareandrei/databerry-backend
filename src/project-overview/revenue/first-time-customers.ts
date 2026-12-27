import { chunk, fetchAllPages } from '../../common/paginate'
import { localMidnightUtc } from '../../common/tz'
import type { OverviewDeps } from '../provider-call'
import type { ProjectCharge } from './project-charges'
import type { SelectedStripeAccount } from './stripe-revenue'

/** Customer ids per lookup: they travel in the request URL. */
const CUSTOMERS_PER_QUERY = 150

/**
 * How many people among `payers` hadn't paid before. One person can have
 * several Stripe customers (a new one per checkout), so customers with the
 * same email count once, and an earlier payment of any of them counts for all.
 */
export function countFirstTimeCustomers(
  payers: Iterable<string>,
  paidBefore: ReadonlySet<string>,
  emailOf: ReadonlyMap<string, string>,
): number {
  const people = new Map<string, boolean>()
  for (const customerId of payers) {
    const person = emailOf.get(customerId) ?? customerId
    people.set(person, (people.get(person) ?? true) && !paidBefore.has(customerId))
  }
  return [...people.values()].filter(isNew => isNew).length
}

/** People whose first payment is among `charges` (all from `dateFrom` on). */
export async function fetchFirstTimeCustomers(
  deps: OverviewDeps,
  charges: ProjectCharge[],
  dateFrom: string,
  tz: string,
): Promise<number> {
  const beforeISO = localMidnightUtc(dateFrom, tz).toISOString()
  const payersOf = new Map<SelectedStripeAccount, Set<string>>()
  for (const { account, customerId } of charges) {
    // A payment without a customer is somebody, but we can't tell if they're new.
    if (!customerId) continue
    const payers = payersOf.get(account) ?? new Set<string>()
    payersOf.set(account, payers.add(customerId))
  }

  const payers = new Set([...payersOf.values()].flatMap(ids => [...ids]))
  const [paidBefore, emailOf] = await Promise.all([
    Promise.all(
      [...payersOf].flatMap(([account, ids]) =>
        chunk([...ids], CUSTOMERS_PER_QUERY).map(some =>
          fetchEarlierPayers(deps, account, some, beforeISO),
        ),
      ),
    ),
    fetchCustomerEmails(deps, [...payers]),
  ])
  return countFirstTimeCustomers(payers, new Set(paidBefore.flat()), emailOf)
}

async function fetchEarlierPayers(
  { stripeRepository }: OverviewDeps,
  { accountId, productFilter }: SelectedStripeAccount,
  customerIds: string[],
  beforeISO: string,
): Promise<string[]> {
  if (productFilter.length === 0) {
    const rows = await fetchAllPages((from, to) =>
      stripeRepository.findEarlierPayers(accountId, customerIds, beforeISO, { from, to }),
    )
    return rows.map(r => r.customer_id as string)
  }
  const rows = await fetchAllPages((from, to) =>
    stripeRepository.findEarlierPayersOfProducts(accountId, productFilter, customerIds, beforeISO, {
      from,
      to,
    }),
  )
  return rows.flatMap(r => {
    const embedded = r.stripe_charges as unknown
    const charge = (Array.isArray(embedded) ? embedded[0] : embedded) as
      | { customer_id: string | null }
      | undefined
    return charge?.customer_id ? [charge.customer_id] : []
  })
}

/** Stripe customer id → lower-case email, for the customers who have one. */
export async function fetchCustomerEmails(
  { stripeRepository }: Pick<OverviewDeps, 'stripeRepository'>,
  customerIds: string[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const results = await Promise.all(
    chunk(customerIds, CUSTOMERS_PER_QUERY).map(ids => stripeRepository.findCustomersByIds(ids)),
  )
  for (const { data, error } of results) {
    if (error) throw new Error(`stripe_customers read: ${error.message}`)
    for (const c of data ?? []) {
      const email = ((c.email as string | null) ?? '').trim().toLowerCase()
      if (email) out.set(c.id as string, email)
    }
  }
  return out
}
