import { addDaysToDateStr, localMidnightUtc } from '../../common/tz'
import { fetchAccountCharges, type ChargeRow } from '../../stripe/views/storage-queries'
import type { OverviewDeps } from '../provider-call'
import {
  acceptRevenueCurrency,
  selectStripeAccounts,
  type SelectedStripeAccount,
} from './stripe-revenue'

export interface ProjectCharge extends ChargeRow {
  account: SelectedStripeAccount
  /** Set by sources that send the customer with each payment (Polar). */
  customerName?: string | null
  customerEmail?: string | null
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
  conns: { id: string; type?: string }[],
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

  // Polar: orders read live, added on the same one-currency rule.
  const polar = conns.filter(c => c.type === 'polar')
  if (polar.length > 0 && deps.polar) {
    const start = localMidnightUtc(dateFrom, tz)
    const end = localMidnightUtc(addDaysToDateStr(dateTo, 1), tz)
    const sets = await Promise.all(
      polar.map(c =>
        deps
          .polar!.charges(c.id, start, end)
          .then(async set => {
            await deps.health.markOk(c.id)
            return { set, connectionId: c.id }
          })
          .catch(async err => {
            deps.logger.warn(`Polar connection ${c.id} failed${failureSuffix}: ${String(err)}`)
            await deps.health.markFailure(c.id, err)
            out.failed = true
            return null
          }),
      ),
    )
    for (const s of sets) {
      if (!s) continue
      if (!acceptRevenueCurrency(deps.logger, out.currency, s.set.currency, s.connectionId)) continue
      out.currency ??= s.set.currency
      const account = { connectionId: s.connectionId, accountId: `polar:${s.connectionId}`, productFilter: [] }
      for (const r of s.set.rows) out.rows.push({ ...r, account })
    }
    if (out.connectionId === conns[0].id && selected.length === 0) out.connectionId = polar[0].id
  }
  return out
}
