/**
 * Before/after maths for a decision — pure, so it's tested without a
 * database or a provider.
 *
 * The comparison is two windows of equal length: the days from the
 * decision up to yesterday (at most 28), and the same number of days just
 * before it. Today is left out because it isn't over yet, and a half day
 * would make "after" look worse than it is.
 */

/** Longest window compared, in days. */
export const MAX_WINDOW_DAYS = 28
/** Fewer days after than this and any comparison is noise. */
export const MIN_DAYS_AFTER = 3

const DAY_MS = 24 * 60 * 60 * 1000

export interface ImpactWindows {
  /** Days in each window (0 when the decision is today or later). */
  days: number
  before: { from: string; to: string }
  after: { from: string; to: string }
}

export interface WindowNumbers {
  from: string
  to: string
  /** null = the source isn't connected / couldn't be read. */
  visitors: number | null
  /** In the Stripe account's currency (as the graph shows it). */
  revenue: number | null
  conversions: number | null
  sources: { source: string; label: string; visitors: number }[]
}

export interface MetricChange {
  metric: 'visitors' | 'revenue' | 'conversions'
  before: number
  after: number
  /** Percent change; null when "before" was 0 (nothing to compare against). */
  changePct: number | null
}

export interface SourceShift {
  source: string
  label: string
  before: number
  after: number
  change: number
}

export interface DecisionAnalysis {
  status: 'ready' | 'too_early'
  /** Days compared on each side (or, when too early, days so far). */
  days: number
  before: WindowNumbers | null
  after: WindowNumbers | null
  changes: MetricChange[]
  sourceShifts: SourceShift[]
  /** Other decisions inside the compared period — they muddy the picture. */
  overlapping: { title: string; happenedOn: string }[]
  /** The AI's plain-language read. null when AI isn't available. */
  summary: string | null
  generatedAt: string
}

/** `YYYY-MM-DD` ± days, in UTC date arithmetic. */
export function addDays(ymd: string, days: number): string {
  const t = Date.parse(`${ymd}T00:00:00Z`) + days * DAY_MS
  return new Date(t).toISOString().slice(0, 10)
}

function daysBetween(fromYmd: string, toYmd: string): number {
  return Math.round(
    (Date.parse(`${toYmd}T00:00:00Z`) - Date.parse(`${fromYmd}T00:00:00Z`)) / DAY_MS,
  )
}

/** Today's date in `tz`, as `YYYY-MM-DD`. */
export function todayIn(tz: string, now = new Date()): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(now)
  } catch {
    return now.toISOString().slice(0, 10)
  }
}

export function impactWindows(happenedOn: string, today: string): ImpactWindows {
  const yesterday = addDays(today, -1)
  const days = Math.max(0, Math.min(MAX_WINDOW_DAYS, daysBetween(happenedOn, yesterday) + 1))
  return {
    days,
    after: { from: happenedOn, to: addDays(happenedOn, Math.max(days, 1) - 1) },
    before: { from: addDays(happenedOn, -Math.max(days, 1)), to: addDays(happenedOn, -1) },
  }
}

export function pctChange(before: number, after: number): number | null {
  if (before === 0) return after === 0 ? 0 : null
  return Math.round(((after - before) / before) * 1000) / 10
}

export function metricChanges(before: WindowNumbers, after: WindowNumbers): MetricChange[] {
  const out: MetricChange[] = []
  for (const metric of ['visitors', 'revenue', 'conversions'] as const) {
    const b = before[metric]
    const a = after[metric]
    if (b == null || a == null) continue
    out.push({ metric, before: b, after: a, changePct: pctChange(b, a) })
  }
  return out
}

/** Where visitors came from, before vs after — biggest moves first. */
export function sourceShifts(
  before: WindowNumbers,
  after: WindowNumbers,
  limit = 6,
): SourceShift[] {
  const bySource = new Map<string, SourceShift>()
  for (const [side, list] of [
    ['before', before.sources],
    ['after', after.sources],
  ] as const) {
    for (const s of list) {
      const row = bySource.get(s.source) ?? {
        source: s.source,
        label: s.label,
        before: 0,
        after: 0,
        change: 0,
      }
      row[side] += s.visitors
      bySource.set(s.source, row)
    }
  }
  return [...bySource.values()]
    .map(r => ({ ...r, change: r.after - r.before }))
    .filter(r => r.change !== 0)
    .sort((a, b) => Math.abs(b.change) - Math.abs(a.change))
    .slice(0, limit)
}

/** The prompt the AI writes its read from. Numbers only — no raw events. */
export function buildImpactPrompt(
  decision: { title: string; note: string | null; happenedOn: string },
  analysis: Pick<
    DecisionAnalysis,
    'days' | 'before' | 'after' | 'changes' | 'sourceShifts' | 'overlapping'
  >,
): string {
  const lines = [
    `Decision: "${decision.title}" on ${decision.happenedOn}.`,
    decision.note ? `Founder's note: ${decision.note}` : null,
    '',
    `Compared: ${analysis.days} days before (${analysis.before?.from} to ${analysis.before?.to}) vs ${analysis.days} days after (${analysis.after?.from} to ${analysis.after?.to}).`,
    '',
    'Totals (before → after, % change):',
    ...(analysis.changes.length
      ? analysis.changes.map(
          c =>
            `- ${c.metric}: ${round(c.before)} → ${round(c.after)} (${c.changePct == null ? 'new' : `${c.changePct > 0 ? '+' : ''}${c.changePct}%`})`,
        )
      : ['- (no metrics available)']),
    '',
    'Traffic sources with the biggest change in visitors (before → after):',
    ...(analysis.sourceShifts.length
      ? analysis.sourceShifts.map(s => `- ${s.label}: ${s.before} → ${s.after}`)
      : ['- (no source data)']),
  ]
  if (analysis.overlapping.length) {
    lines.push(
      '',
      'Other decisions in the same period (they may explain part of the change):',
      ...analysis.overlapping.map(o => `- ${o.happenedOn}: "${o.title}"`),
    )
  }
  return lines.filter(l => l != null).join('\n')
}

export const IMPACT_SYSTEM_PROMPT = [
  'You help a small business owner see what happened after a decision they made.',
  'You get the decision and before/after numbers from their analytics and payments.',
  '',
  'Write for a busy founder, in plain words:',
  '- First line: one sentence verdict, with the key number (e.g. "Visitors are up 34% since the switch, mostly from Facebook.").',
  '- Then 2 to 4 short bullet points: what moved, where it came from, and what it means for revenue.',
  '- End with one line starting "Next:" suggesting one concrete thing to check or try.',
  '',
  'Rules:',
  '- Only use the numbers given. Never invent numbers.',
  '- Say "since" or "after", not "because of": this is a correlation, not proof. If other decisions overlap, or the numbers are small (a few dozen visitors, a handful of payments), say the picture isn\'t clear yet.',
  '- Link the decision to the sources that changed when it makes sense (e.g. an ads switch → the matching ad sources).',
  '- Revenue is in the account currency; write it with a $ sign unless told otherwise.',
  '- No headings. Under 110 words.',
].join('\n')

function round(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(2)
}
