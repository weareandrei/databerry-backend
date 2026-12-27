import type { OverviewInsight } from '../overview-types'

/*
 * What's worth knowing across the projects: what moved compared with the same
 * number of days before, and what we noticed. Pure: `fetch-insights.ts` brings
 * the facts.
 */

export interface Move {
  now: number
  was: number
}

/** What we know about one project. A missing part is a tool that isn't there or failed. */
export interface ProjectFacts {
  projectId: string
  /** "acme.app", or the project's name. */
  name: string
  revenue?: Move & { currency: string | null; payments: number }
  visitors?: Move
  sources?: (Move & { source: string; label: string })[]
  campaigns?: {
    key: string
    name: string
    spend: number | null
    revenue: number | null
    currency: string | null
  }[]
  errors?: { id: string; count: number; level: string }[]
}

export interface InsightRange {
  days: number
  /** The range ends today, and today isn't over. */
  running: boolean
  /** What the error counts cover, e.g. "in the last 7 days". */
  errorPeriod: string
}

/** More than this stops being a quick read. */
export const MAX_INSIGHTS = 4
/** Smaller moves only show when there's nothing bigger to say. */
const NOTABLE_PERCENT = 5
/** Below this nothing really changed. */
const MIN_PERCENT = 1
/** Fewer visitors than this swing too easily. */
const MIN_VISITORS = 100
/** A percentage of almost nothing says nothing. */
const MIN_VISITORS_BEFORE = 20
/** Both stretches together. One sale more or less isn't news. */
const MIN_PAYMENTS = 5
const MIN_AD_SPEND = 50
const MIN_ERROR_COUNT = 20
const ERROR_LEVELS = ['error', 'fatal']

const count = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 })

function money(value: number, currency: string | null): string {
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: (currency ?? 'usd').toUpperCase(),
      maximumFractionDigits: 0,
    }).format(value)
  } catch {
    return count.format(value)
  }
}

/** Change in percent with one decimal; null when there was nothing before. */
export function changePercent({ now, was }: Move): number | null {
  return was > 0 ? Math.round(((now - was) / was) * 1000) / 10 : null
}

/**
 * The change, unless it isn't news. Today isn't over, so a range that ends
 * today is always a bit behind: a fall only counts when it's bigger than one
 * missing day explains.
 */
function newsworthyPercent(move: Move, { days, running }: InsightRange): number | null {
  const percent = changePercent(move)
  if (percent === null || Math.abs(percent) < MIN_PERCENT) return null
  if (percent < 0 && running && move.now >= (move.was * (days - 1)) / days) return null
  return percent
}

const enoughVisitors = ({ now, was }: Move) =>
  Math.max(now, was) >= MIN_VISITORS && was >= MIN_VISITORS_BEFORE

const moved = (percent: number) => `${percent > 0 ? 'up' : 'down'} ${Math.abs(percent)}%`
const directionOf = (percent: number) => (percent > 0 ? 'up' : 'down')

type Ranked = { insight: OverviewInsight; percent: number }
const biggestFirst = (a: Ranked, b: Ranked) => Math.abs(b.percent) - Math.abs(a.percent)

/** Revenue or visitors of a project, whichever moved more. */
function biggestMove(project: ProjectFacts, range: InsightRange): Ranked | null {
  const { projectId, name, revenue, visitors } = project
  const moves: Ranked[] = []
  const add = (
    metric: 'revenue' | 'visitors',
    percent: number | null,
    show: (metric: 'now' | 'was') => string,
  ) => {
    if (percent === null) return
    const verb = metric === 'revenue' ? 'is' : 'are'
    moves.push({
      percent,
      insight: {
        id: `${projectId}-${metric}`,
        projectId,
        kind: metric === 'revenue' ? 'revenue' : 'source',
        direction: directionOf(percent),
        title: `${name} ${metric} ${verb} ${moved(percent)}`,
        detail: `${show('now')}, was ${show('was')}`,
        question: `Why ${verb} ${name} ${metric} ${moved(percent)}?`,
      },
    })
  }
  if (revenue && revenue.payments >= MIN_PAYMENTS) {
    add('revenue', newsworthyPercent(revenue, range), k => money(revenue[k], revenue.currency))
  }
  if (visitors && enoughVisitors(visitors)) {
    add('visitors', newsworthyPercent(visitors, range), k => count.format(visitors[k]))
  }
  return moves.sort(biggestFirst)[0] ?? null
}

/** The traffic source that moved most, over all projects. */
function sourceMove(projects: ProjectFacts[], range: InsightRange): OverviewInsight | null {
  const moves = projects.flatMap(({ projectId, name, sources = [] }) =>
    sources.flatMap((s): Ranked[] => {
      // "Other" is where we don't know: nothing to act on.
      if (s.source === 'unset' || !enoughVisitors(s)) return []
      const percent = newsworthyPercent(s, range)
      if (percent === null || Math.abs(percent) < NOTABLE_PERCENT) return []
      return [
        {
          percent,
          insight: {
            id: `${projectId}-source-${s.source}`,
            projectId,
            kind: 'source',
            direction: directionOf(percent),
            title: `${s.label} traffic to ${name} is ${moved(percent)}`,
            detail: `${count.format(s.now)} visitors, was ${count.format(s.was)}`,
            question: `What changed with ${s.label} traffic on ${name}?`,
          },
        },
      ]
    }),
  )
  return moves.sort(biggestFirst)[0]?.insight ?? null
}

/** The campaign that loses the most money. */
function losingCampaign(projects: ProjectFacts[]): OverviewInsight | null {
  const losing = projects.flatMap(({ projectId, campaigns = [] }) =>
    campaigns.flatMap(c =>
      // Without payments we can't say whether an ad pays off.
      c.spend !== null && c.revenue !== null && c.spend >= MIN_AD_SPEND && c.spend > c.revenue
        ? [{ projectId, key: c.key, name: c.name, currency: c.currency, spend: c.spend, back: c.revenue }]
        : [],
    ),
  )
  const worst = losing.sort((a, b) => b.spend - b.back - (a.spend - a.back))[0]
  if (!worst) return null
  return {
    id: `${worst.projectId}-campaign-${worst.key}`,
    projectId: worst.projectId,
    kind: 'campaign',
    direction: null,
    title: `“${worst.name}” ads lose money`,
    detail: `${money(worst.spend, worst.currency)} spent, ${money(worst.back, worst.currency)} back`,
    question: `Should I keep the “${worst.name}” ads?`,
  }
}

/** The error people hit most. */
function topError(projects: ProjectFacts[], { errorPeriod }: InsightRange): OverviewInsight | null {
  const worst = projects
    .flatMap(({ projectId, name, errors = [] }) => errors.map(e => ({ projectId, name, ...e })))
    .filter(e => ERROR_LEVELS.includes(e.level) && e.count >= MIN_ERROR_COUNT)
    .sort((a, b) => b.count - a.count)[0]
  if (!worst) return null
  return {
    id: `${worst.projectId}-error-${worst.id}`,
    projectId: worst.projectId,
    kind: 'error',
    direction: null,
    title: `An error keeps hitting ${worst.name}`,
    detail: `${count.format(worst.count)} times ${errorPeriod}`,
    question: `What's the error on ${worst.name}?`,
  }
}

/** The few most telling ones, in the order to show them. */
export function pickInsights(projects: ProjectFacts[], range: InsightRange): OverviewInsight[] {
  const moves = projects
    .flatMap(p => biggestMove(p, range) ?? [])
    .sort(biggestFirst)
  const big = moves.filter(m => Math.abs(m.percent) >= NOTABLE_PERCENT)
  const small = moves.filter(m => Math.abs(m.percent) < NOTABLE_PERCENT)
  return [
    ...big.map(m => m.insight),
    sourceMove(projects, range),
    losingCampaign(projects),
    topError(projects, range),
    ...small.map(m => m.insight),
  ]
    .filter(i => i !== null)
    .slice(0, MAX_INSIGHTS)
}
