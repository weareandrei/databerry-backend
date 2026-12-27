import { addDaysToDateStr, hourInTz, todayInTz } from '../common/tz'
import type { ProjectOverviewService } from '../project-overview/project-overview.service'
import type { OverviewChartResponse, PrimaryMetric, SecondaryMetric } from '../project-overview/overview-types'
import type { MetricColumns, MetricKey, ProjectNumbers } from './signals'

/** Pairs the graph can read in one go: bars and a line. */
const PAIRS: readonly [PrimaryMetric, SecondaryMetric][] = [
  ['visitors', 'revenue'],
  ['conversions', 'bounce_rate'],
  ['pageviews', 'avg_session_sec'],
]
const KEY: Record<string, MetricKey> = {
  visitors: 'visitors',
  conversions: 'signups',
  pageviews: 'pageviews',
  revenue: 'revenue',
  bounce_rate: 'bounce_rate',
  avg_session_sec: 'avg_session_sec',
}

const monthKey = (date: string) => date.slice(0, 7)
function monthStart(date: string, back: number): string {
  const [y, m] = date.split('-').map(Number) as [number, number]
  const d = new Date(Date.UTC(y, m - 1 - back, 1))
  return d.toISOString().slice(0, 10)
}
const daysInMonth = (date: string) => {
  const [y, m] = date.split('-').map(Number) as [number, number]
  return new Date(Date.UTC(y, m, 0)).getUTCDate()
}

/** Bars and line of a graph as two columns; a tool that isn't there is all `null`. */
function columns(chart: OverviewChartResponse | null, pair: readonly [PrimaryMetric, SecondaryMetric], n: number): MetricColumns {
  const [primary, secondary] = pair
  const out: MetricColumns = {}
  out[KEY[primary]!] = chart && !chart.primaryUnavailable ? chart.buckets.map(b => b.total) : Array(n).fill(null)
  if (secondary) {
    // Bounce rate comes as a share (0.4); the AI reads percentages (40).
    const scale = secondary === 'bounce_rate' ? 100 : 1
    out[KEY[secondary]!] =
      chart && !chart.secondaryUnavailable
        ? chart.buckets.map(b => (b.secondary === null ? null : b.secondary * scale))
        : Array(n).fill(null)
  }
  return out
}

/**
 * Everything the AI gets about one project: 24 hours by the hour, 31 days
 * by the day, 13 months by the month, its sources and its subscriptions.
 * About 20 reads from the tools; one failing leaves its column empty.
 */
export async function fetchProjectNumbers(
  overview: ProjectOverviewService,
  userId: string,
  project: { id: string; name: string },
  tz: string,
  now: Date = new Date(),
): Promise<ProjectNumbers> {
  const today = todayInTz(tz, now)
  const yesterday = addDaysToDateStr(today, -1)
  const soft = <T>(p: Promise<T>) => p.catch(() => null)

  // Days: the 31 whole days up to yesterday.
  const dayRange = { from: addDaysToDateStr(yesterday, -30), to: yesterday }
  const daily = await Promise.all(
    PAIRS.map(pair => soft(overview.fetchPeriodChart(userId, project.id, dayRange, 'day', pair[0], pair[1], tz))),
  )
  // Months: 12 whole ones, and this one so far.
  const monthRange = { from: monthStart(today, 12), to: today }
  const monthly = await Promise.all(
    PAIRS.map(pair => soft(overview.fetchPeriodChart(userId, project.id, monthRange, 'month', pair[0], pair[1], tz))),
  )
  // Hours: yesterday's and today's, then the last 24 whole ones.
  const hourPairs = PAIRS.slice(0, 2)
  const [hoursYesterday, hoursToday] = await Promise.all(
    [yesterday, today].map(day =>
      Promise.all(hourPairs.map(pair => soft(overview.fetchHourChart(userId, project.id, day, pair[0], pair[1], tz, now)))),
    ),
  )
  const [sources7, sourcesPrev, subscriptions] = await Promise.all([
    soft(overview.fetchSources(userId, project.id, addDaysToDateStr(yesterday, -6), yesterday, 8, tz)),
    soft(overview.fetchSources(userId, project.id, addDaysToDateStr(yesterday, -13), addDaysToDateStr(yesterday, -7), 20, tz)),
    soft(overview.fetchSubscriptions(userId, project.id, { from: addDaysToDateStr(today, -29), to: today }, tz)),
  ])

  const dayLabels = Array.from({ length: 31 }, (_, i) => addDaysToDateStr(dayRange.from, i))
  const monthLabels = Array.from({ length: 13 }, (_, i) => monthKey(monthStart(today, 12 - i)))

  const merge = (charts: (OverviewChartResponse | null)[], pairs: typeof PAIRS, n: number) =>
    Object.assign({}, ...charts.map((c, i) => columns(c, pairs[i]!, n))) as MetricColumns

  // The hour now isn't over: the 24 before it.
  const hourNow = hourInTz(now, tz)
  const pick = (cols: MetricColumns, from: number, to: number): MetricColumns =>
    Object.fromEntries(Object.entries(cols).map(([k, v]) => [k, (v ?? []).slice(from, to)]))
  const yCols = merge(hoursYesterday!, hourPairs, 24)
  const tCols = merge(hoursToday!, hourPairs, 24)
  const hourly: MetricColumns = {}
  for (const key of Object.keys({ ...yCols, ...tCols }) as MetricKey[]) {
    hourly[key] = [...(pick(yCols, hourNow, 24)[key] ?? []), ...(pick(tCols, 0, hourNow)[key] ?? [])]
  }
  const hourLabel = (day: string, h: number) =>
    `${new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' })} ${String(h).padStart(2, '0')}:00`
  const hourLabels = [
    ...Array.from({ length: 24 - hourNow }, (_, i) => hourLabel(yesterday, hourNow + i)),
    ...Array.from({ length: hourNow }, (_, i) => hourLabel(today, i)),
  ]

  // Without the week before, every source would read as "new": leave them out.
  const prev = sourcesPrev ? new Map(sourcesPrev.sources.map(s => [s.label, s.visitors])) : null
  return {
    name: project.name,
    currency: subscriptions?.currency ?? null,
    hourly: { labels: hourLabels, metrics: hourly },
    daily: { labels: dayLabels, metrics: merge(daily, PAIRS, 31) },
    monthly: {
      labels: monthLabels,
      metrics: merge(monthly, PAIRS, 13),
      // Today is only part done: counting it as a whole day makes the month look behind pace.
      currentMonthDaysElapsed: Number(today.slice(8, 10)) - 1 + hourNow / 24,
      currentMonthDays: daysInMonth(today),
    },
    sources: prev ? (sources7?.sources ?? []).map(s => ({ label: s.label, last7: s.visitors, prev7: prev.get(s.label) ?? 0 })) : [],
    subscriptions: subscriptions?.connected
      ? {
          mrr: subscriptions.mrr,
          previousMrr: subscriptions.previousMrr,
          subscribers: subscriptions.subscribers,
          cancelled30d: subscriptions.cancelled,
        }
      : null,
  }
}
