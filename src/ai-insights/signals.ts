/**
 * The maths done before the AI sees anything: what changed, against what,
 * and whether it's big enough to matter. The AI only judges and explains,
 * so it never has to add up a column (and can't get one wrong).
 */

export const METRICS = [
  'visitors',
  'signups',
  'revenue',
  'pageviews',
  'bounce_rate',
  'avg_session_sec',
] as const
export type MetricKey = (typeof METRICS)[number]

/** Per metric, one value per row; `null` when that tool isn't connected or failed. */
export type MetricColumns = Partial<Record<MetricKey, (number | null)[]>>

export interface ProjectNumbers {
  name: string
  currency: string | null
  /** The last 24 whole hours, oldest first: "Mon 14:00". */
  hourly: { labels: string[]; metrics: MetricColumns }
  /** The last 31 whole days (ending yesterday), oldest first: `YYYY-MM-DD`. */
  daily: { labels: string[]; metrics: MetricColumns }
  /** The last 12 whole months then the current one so far, oldest first: `YYYY-MM`. */
  monthly: { labels: string[]; metrics: MetricColumns; currentMonthDaysElapsed: number; currentMonthDays: number }
  /** Visitors per source, last 7 days and the 7 before. */
  sources: { label: string; last7: number; prev7: number }[]
  subscriptions: { mrr: number | null; previousMrr: number | null; subscribers: number | null; cancelled30d: number | null } | null
}

export interface Signal {
  metric: string
  what: string
  /** Relative change, `0.25` = +25%. `null` when there's nothing to compare with. */
  change: number | null
  notable: boolean
}

const COUNTS: ReadonlySet<MetricKey> = new Set(['visitors', 'signups', 'revenue', 'pageviews'])

type Span = 'day' | 'week' | 'fortnight' | 'month'

/**
 * Below these (the bigger side of a comparison) a change is noise:
 * 20 → 55 visitors a month isn't "+175%" news. Grows with the period.
 */
const MIN_BASE: Record<MetricKey, Record<Span, number>> = {
  visitors: { day: 40, week: 150, fortnight: 250, month: 500 },
  pageviews: { day: 80, week: 300, fortnight: 500, month: 1000 },
  signups: { day: 5, week: 10, fortnight: 15, month: 25 },
  // Money always counts, but a few coins don't.
  revenue: { day: 50, week: 100, fortnight: 150, month: 200 },
  // Rates only mean something on enough visits: judged by the visitors' bar.
  bounce_rate: { day: 0, week: 0, fortnight: 0, month: 0 },
  avg_session_sec: { day: 0, week: 0, fortnight: 0, month: 0 },
}

/** Per period length: a day swings more than a week. */
const MIN_CHANGE = { day: 0.5, week: 0.25, fortnight: 0.2, month: 0.2 } as const

const sum = (xs: (number | null)[]) => xs.reduce<number>((a, b) => a + (b ?? 0), 0)
const known = (xs: (number | null)[]) => xs.filter((x): x is number => x !== null && Number.isFinite(x))
const mean = (xs: (number | null)[]) => {
  const k = known(xs)
  return k.length ? k.reduce((a, b) => a + b, 0) / k.length : null
}
const median = (xs: number[]) => {
  if (!xs.length) return null
  const s = [...xs].sort((a, b) => a - b)
  const m = Math.floor(s.length / 2)
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2
}
const rel = (cur: number, base: number) => (base === 0 ? (cur === 0 ? 0 : null) : (cur - base) / base)

/** Sums for counts, averages for rates. */
function combine(metric: MetricKey, xs: (number | null)[]): number | null {
  if (known(xs).length === 0) return null
  return COUNTS.has(metric) ? sum(xs) : mean(xs)
}

function isNotable(metric: MetricKey, cur: number, base: number, change: number | null, span: Span): boolean {
  const min = MIN_BASE[metric][span]
  if (change === null) return COUNTS.has(metric) && cur >= min * 2
  if (Math.max(cur, base) < min) return false
  if (metric === 'bounce_rate') return Math.abs(cur - base) >= 8 // percentage points
  return Math.abs(change) >= MIN_CHANGE[span]
}

export function fmt(metric: MetricKey | 'conversion_rate', v: number | null, currency: string | null = null): string {
  if (v === null) return '–'
  if (metric === 'revenue') return `${currency ? currency.toUpperCase() + ' ' : ''}${Math.round(v).toLocaleString('en-US')}`
  if (metric === 'bounce_rate' || metric === 'conversion_rate') return `${Number(v.toFixed(1))}%`
  if (metric === 'avg_session_sec') return `${Math.round(v)}s`
  return Math.round(v).toLocaleString('en-US')
}

/** How each metric is named in the changes the AI reads. */
const NAME: Record<MetricKey, string> = {
  visitors: 'Visitors',
  signups: 'Sign-ups',
  revenue: 'Revenue',
  pageviews: 'Page views',
  bounce_rate: 'Bounce rate',
  avg_session_sec: 'Avg. session',
}

const pct = (c: number | null) => (c === null ? 'new' : `${c >= 0 ? '+' : ''}${Math.round(c * 100)}%`)

function compare(
  metric: MetricKey,
  label: string,
  cur: number | null,
  base: number | null,
  span: Span,
  currency: string | null,
  /** Rates: only notable when this many visitors back them. */
  enoughVisits = true,
): Signal | null {
  if (cur === null || base === null || (cur === 0 && base === 0)) return null
  const change = rel(cur, base)
  return {
    metric,
    what: `${NAME[metric]}, ${label}: ${fmt(metric, cur, currency)} vs ${fmt(metric, base, currency)} (${pct(change)})`,
    change,
    notable: enoughVisits && isNotable(metric, cur, base, change, span),
  }
}

/** Every comparison worth making, each marked whether it clears the bar. */
export function computeSignals(p: ProjectNumbers): Signal[] {
  const out: Signal[] = []
  const add = (s: Signal | null) => s && out.push(s)
  const d = p.daily.metrics
  const n = p.daily.labels.length

  // Bounce and session length swing wildly on a handful of visits.
  const visitsOk = (from: number, to: number) => {
    const span = to - from
    const need = span <= 1 ? MIN_BASE.visitors.day : span <= 7 ? MIN_BASE.visitors.week : MIN_BASE.visitors.fortnight
    return sum((d.visitors ?? []).slice(from, to)) >= need
  }

  for (const metric of METRICS) {
    const col = d[metric]
    if (!col || known(col).length === 0) continue
    // Yesterday against the same weekday of the 4 weeks before: weekends look like weekends.
    // Only rates need enough visits behind them: counts have their own bar,
    // and revenue or sign-ups matter even without a traffic tool.
    const enough = (from: number, to: number) => COUNTS.has(metric) || visitsOk(from, to)
    const yesterday = col[n - 1] ?? null
    const sameDays = known([col[n - 8], col[n - 15], col[n - 22], col[n - 29]].map(x => x ?? null))
    add(compare(metric, `yesterday vs a usual ${weekday(p.daily.labels[n - 1])}`, yesterday, median(sameDays), 'day', p.currency, enough(n - 1, n)))
    add(compare(metric, 'last 7 days vs the 7 before', combine(metric, col.slice(n - 7)), combine(metric, col.slice(n - 14, n - 7)), 'week', p.currency, enough(n - 7, n)))
    add(compare(metric, 'last 14 days vs the 14 before', combine(metric, col.slice(n - 14)), combine(metric, col.slice(n - 28, n - 14)), 'fortnight', p.currency, enough(n - 14, n)))
  }

  // Conversion: sign-ups per visitor, which a traffic swing alone doesn't move.
  const v = d.visitors
  const s = d.signups
  // Sign-ups not tracked at all isn't a 0% rate.
  if (v && s && known(s).length > 0) {
    const rate = (from: number, to: number) => {
      const vis = sum(v.slice(from, to))
      return vis >= 100 ? (sum(s.slice(from, to)) / vis) * 100 : null
    }
    const cur = rate(n - 14, n)
    const base = rate(n - 28, n - 14)
    if (cur !== null && base !== null) {
      const change = rel(cur, base)
      out.push({
        metric: 'conversion_rate',
        what: `Sign-up rate, last 14 days vs the 14 before: ${fmt('conversion_rate', cur)} vs ${fmt('conversion_rate', base)} (${pct(change)})`,
        change,
        notable: sum(s.slice(n - 28)) >= 10 && change !== null && Math.abs(change) >= 0.3,
      })
    }
  }

  // Months: the last whole one against the 3 before, and where this one is heading.
  const m = p.monthly.metrics
  const k = p.monthly.labels.length
  for (const metric of ['visitors', 'signups', 'revenue'] as const) {
    const col = m[metric]
    if (!col || k < 5) continue
    add(compare(metric, `${p.monthly.labels[k - 2]} vs the 3 months before (average)`, col[k - 2] ?? null, mean(col.slice(k - 5, k - 2)), 'month', p.currency))
    const sofar = col[k - 1]
    const { currentMonthDaysElapsed: done, currentMonthDays: all } = p.monthly
    if (sofar != null && done >= 7) {
      add(compare(metric, `${p.monthly.labels[k - 1]} on pace (${Number(done.toFixed(1))} of ${all} days) vs ${p.monthly.labels[k - 2]}`, (sofar / done) * all, col[k - 2] ?? null, 'month', p.currency))
    }
    // A record month says more than a percentage.
    const whole = known(col.slice(0, k - 1))
    const last = col[k - 2]
    if (last != null && whole.length >= 6 && last > 0 && last === Math.max(...whole) && last >= MIN_BASE[metric].month) {
      out.push({ metric, what: `${NAME[metric]}: ${p.monthly.labels[k - 2]} was the best month of the last ${whole.length} (${fmt(metric, last, p.currency)})`, change: null, notable: true })
    }
  }

  // Where visitors come from: a source drying up is often the story behind a dip.
  for (const src of p.sources) {
    const change = rel(src.last7, src.prev7)
    out.push({
      metric: 'source',
      what: `Visitors from ${src.label}, last 7 days vs the 7 before: ${src.last7} vs ${src.prev7} (${pct(change)})`,
      change,
      notable: Math.max(src.last7, src.prev7) >= 60 && (change === null || Math.abs(change) >= 0.3),
    })
  }

  const subs = p.subscriptions
  if (subs?.mrr != null && subs.previousMrr != null) {
    add(compare('revenue', 'recurring per month, now vs 30 days ago', subs.mrr, subs.previousMrr, 'month', p.currency))
  }
  if (subs?.cancelled30d != null && subs.subscribers != null && subs.cancelled30d > 0) {
    const share = subs.cancelled30d / Math.max(1, subs.subscribers + subs.cancelled30d)
    out.push({
      metric: 'subscriptions',
      what: `Subscriptions: ${subs.cancelled30d} cancelled in the last 30 days (${Math.round(share * 100)}% of subscribers)`,
      change: null,
      notable: subs.cancelled30d >= 3 && share >= 0.05,
    })
  }
  return out
}

/**
 * Lasting facts rather than changes: a business with visitors but no
 * revenue or sign-ups hasn't "changed", yet calling it stable would be
 * wrong. Only for tools that are connected (a column with numbers in it).
 */
export function computeSituation(p: ProjectNumbers): string[] {
  const d = p.daily.metrics
  const last30 = (m: MetricKey) => {
    const col = d[m]
    return col && known(col).length > 0 ? sum(col.slice(-30)) : null
  }
  const visitors = last30('visitors')
  const signups = last30('signups')
  const revenue = last30('revenue')
  const out: string[] = []
  const seen = visitors !== null ? `${fmt('visitors', visitors)} visitors` : null

  if (revenue === 0) {
    out.push(
      `No revenue in the last 30 days${seen ? ` (${seen}` : ''}${seen && signups !== null ? `, ${fmt('signups', signups)} sign-ups)` : seen ? ')' : ''}.`,
    )
  }
  if (signups === 0 && visitors !== null && visitors >= 100) {
    out.push(`No sign-ups in the last 30 days, from ${seen}.`)
  }
  if (visitors === 0) out.push('No visitors recorded in the last 30 days: the tracking may not be on the site.')
  return out
}

function weekday(date: string | undefined): string {
  if (!date) return 'day'
  return new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' })
}

/** A small table: one header, one row per period, numbers only. */
export function table(labels: string[], metrics: MetricColumns, currency: string | null): string {
  const cols = METRICS.filter(m => metrics[m] && known(metrics[m]!).length > 0)
  if (cols.length === 0 || labels.length === 0) return '(no data)'
  const head = ['period', ...cols.map(c => (c === 'revenue' && currency ? `revenue_${currency.toLowerCase()}` : c))].join(',')
  const rows = labels.map((l, i) =>
    [l, ...cols.map(c => {
      const v = metrics[c]![i]
      return v === null || v === undefined ? '' : String(Math.round(v * 10) / 10)
    })].join(','),
  )
  return [head, ...rows].join('\n')
}

/** Nothing in it at all: no point asking anyone about it. */
export function isEmpty(p: ProjectNumbers): boolean {
  return METRICS.every(m => known(p.daily.metrics[m] ?? []).every(v => v === 0))
}
