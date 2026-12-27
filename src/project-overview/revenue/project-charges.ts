import { fetchAccountCharges, type ChargeRow } from '../../stripe/views/storage-queries'
import type { OverviewDeps } from '../provider-call'
import {
  acceptRevenueCurrency,
  selectStripeAccounts,
  type SelectedStripeAccount,
} from './stripe-revenue'

export interface ProjectCharge extends ChargeRow {
  account: SelectedStripeAccount
}

export interface ProjectCharges {
  currency: string | null
  rows: ProjectCharge[]
  connectionId: string
  /** Some account couldn't be read, so `rows` isn't everything. */
  failed: boolean
}

/**
 * Stored charges of the project's Stripe accounts in the range, one by one
 * (`stripe-revenue.ts` has them summed per bucket); null = no Stripe.
 */
export async function fetchProjectCharges(
  deps: OverviewDeps,
  conns: { id: string }[],
  dateFrom: string,
  dateTo: string,
  tz: string,
  failureSuffix = '',
): Promise<ProjectCharges | null> {
  if (conns.length === 0) return null
  const { selected, failed } = await selectStripeAccounts(deps, conns, failureSuffix)
  const out: ProjectCharges = {
    currency: null,
    rows: [],
    connectionId: selected[0]?.connectionId ?? conns[0].id,
    failed: failed > 0,
  }
  const sets = await Promise.all(
    selected.map(account =>
      fetchAccountCharges(
        deps.stripeRepository,
        account.accountId,
        dateFrom,
        dateTo,
        account.productFilter,
        tz,
      )
        .then(set => ({ ...set, account }))
        .catch(err => {
          deps.logger.warn(
            `Stripe connection ${account.connectionId} failed${failureSuffix}: ${String(err)}`,
          )
          out.failed = true
          return null
        }),
    ),
  )
  // Same rule as every revenue total: one currency, no conversion.
  for (const set of sets) {
    if (!set) continue
    const { connectionId } = set.account
    if (!acceptRevenueCurrency(deps.logger, out.currency, set.currency, connectionId)) continue
    out.currency ??= set.currency
    for (const r of set.rows) out.rows.push({ ...r, account: set.account })
  }
  return out
}
