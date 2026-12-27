/**
 * Currency handling for revenue aggregates.
 *
 * A Stripe account can take charges in several currencies. Amounts are
 * minor units of THEIR OWN currency, so adding a EUR charge to a USD charge
 * produces a meaningless number. Rule used everywhere revenue is summed:
 *
 *   - Each account reports ONE currency: its primary currency — Stripe's
 *     `default_currency` (stored on `stripe_accounts.default_currency`), or,
 *     when that isn't known yet, the currency with the most charges in the
 *     rows being aggregated (ties → larger total, then alphabetical).
 *   - Only charges in the primary currency are summed. Charges in other
 *     currencies are left out of the total (and logged) rather than being
 *     converted — we have no FX rates, and a silently wrong total is worse
 *     than a visibly partial one.
 *   - When several accounts are merged (overview chart, workspace total),
 *     only accounts whose primary currency matches the first one are added.
 *
 * Responses carry the currency (lower-case ISO code, e.g. 'usd') where
 * the wire shape allows it, so the frontend can stop assuming USD.
 */

export interface CurrencyAmount {
  currency: string
  amount: number
}

export function pickPrimaryCurrency(
  rows: CurrencyAmount[],
  accountDefault: string | null | undefined,
): string | null {
  if (accountDefault) return accountDefault.toLowerCase()
  if (rows.length === 0) return null
  const stats = new Map<string, { count: number; total: number }>()
  for (const r of rows) {
    const c = (r.currency || '').toLowerCase()
    const s = stats.get(c) ?? { count: 0, total: 0 }
    s.count++
    s.total += r.amount
    stats.set(c, s)
  }
  return Array.from(stats.entries()).sort(
    (a, b) => b[1].count - a[1].count || b[1].total - a[1].total || a[0].localeCompare(b[0]),
  )[0][0]
}

/**
 * Keep the rows in `primary`; summarise the rest per currency so callers
 * can log (or surface) what was left out.
 */
export function splitByCurrency<T extends CurrencyAmount>(
  rows: T[],
  primary: string | null,
): { kept: T[]; excluded: { currency: string; amount: number; count: number }[] } {
  if (!primary) return { kept: rows, excluded: [] }
  const kept: T[] = []
  const other = new Map<string, { amount: number; count: number }>()
  for (const r of rows) {
    const c = (r.currency || '').toLowerCase()
    if (c === primary) {
      kept.push(r)
      continue
    }
    const o = other.get(c) ?? { amount: 0, count: 0 }
    o.amount += r.amount
    o.count++
    other.set(c, o)
  }
  return {
    kept,
    excluded: Array.from(other.entries()).map(([currency, v]) => ({ currency, ...v })),
  }
}

/**
 * Stripe's zero-decimal currencies: amounts are whole units (¥500 is 500).
 * From https://docs.stripe.com/currencies#zero-decimal. Not taken from
 * `Intl`, which disagrees with Stripe for some (ISK is 0 decimals in ISO
 * but Stripe still sends ISK ×100).
 */
const ZERO_DECIMAL = new Set([
  'bif', 'clp', 'djf', 'gnf', 'jpy', 'kmf', 'krw', 'mga',
  'pyg', 'rwf', 'ugx', 'vnd', 'vuv', 'xaf', 'xof', 'xpf',
])
/** Stripe's three-decimal currencies (amounts ×1000). */
const THREE_DECIMAL = new Set(['bhd', 'jod', 'kwd', 'omr', 'tnd'])

/** How many of Stripe's smallest units make one unit (USD 100, JPY 1, KWD 1000). */
export function minorUnits(currency: string | null): number {
  const c = (currency ?? '').toLowerCase()
  if (ZERO_DECIMAL.has(c)) return 1
  if (THREE_DECIMAL.has(c)) return 1000
  return 100
}
