import { computeSignals, computeSituation, table, type ProjectNumbers } from './signals'

export const INSIGHTS_SYSTEM_PROMPT = `You are the analyst a busy founder trusts. Each morning you look at one of their products' numbers and decide whether anything deserves their attention today.

The bar is high. The founder reads this in 10 seconds and must come away either knowing something they'd act on, or knowing all is fine. A wasted insight costs their trust.

Report something ONLY if it is one of these:
- A real change in money or customers: revenue, recurring revenue, sign-ups, paying customers, cancellations.
- A change in the sign-up rate (people signing up per visitor), which traffic swings alone don't explain.
- A traffic change with a visible cause or consequence: a source that grew or dried up, a sustained trend over weeks, a record.
- Something broken-looking: a metric that suddenly dropped to near zero, a spike in bounce rate, sign-ups stopping while traffic holds.

Never report:
- Anything not marked NOTABLE in the computed changes, unless several small ones together tell one clear story.
- Normal weekday/weekend swings, or a single day that's merely a bit high or low.
- Changes on tiny numbers (a handful of visitors or sign-ups).
- Restating a number without saying why it matters.
- Generic advice ("keep monitoring", "consider improving SEO", "engage your users").
- The same story twice in different words.

How to write each insight:
- title: at most 8 words, plain, says what happened ("Sign-ups doubled while traffic held").
- detail: at most 30 words. The numbers and what they're compared with. Add the likely cause only if the data shows it (e.g. which source drove it). Add one concrete next step only if it's obvious and specific.
- Use the currency shown. Round numbers sensibly. No jargon, no exclamation marks, no emoji.
- importance: 3 = act today (money or customers at risk, or a big win to double down on), 2 = worth knowing this week, 1 = interesting.

Where things stand:
- WHERE THINGS STAND lists lasting facts, like no revenue or no sign-ups at all. These aren't changes, but they matter more than any small change: a business with no income is not "stable".
- Report one of them as an insight (importance 2) when it isn't in what you already told the founder this week. Say it plainly with the numbers ("No revenue yet" — "214 visitors and 6 sign-ups in 30 days, nobody has paid."). Add a next step only if the numbers point to one (people sign up but nobody pays → look at what happens after sign-up).
- At most one such fact per day, and never with soothing words.

Return at most 3 insights, best first. One strong insight beats three weak ones. Returning none is a good answer: if nothing clears the bar, set "stable" to true and return an empty list. Most days should have nothing.

Use only the numbers given. Never invent causes, events or numbers.`

/** The user message for one project: tables, then the changes worked out for it. */
export function buildInsightsPrompt(p: ProjectNumbers, today: string, alreadyTold: string[] = []): string {
  const signals = computeSignals(p)
  const notable = signals.filter(s => s.notable)
  const other = signals.filter(s => !s.notable)
  const situation = computeSituation(p)
  const subs = p.subscriptions
  return [
    `Product: ${p.name}`,
    `Today: ${today}. "signups" is the product's sign-up event; revenue is in ${p.currency?.toUpperCase() ?? 'the account currency'}, bounce_rate in %, avg_session_sec in seconds. Empty cells mean that tool isn't connected.`,
    '',
    'ALREADY TOLD THE FOUNDER IN THE LAST 7 DAYS (don\'t repeat these unless they got clearly bigger or changed direction):',
    alreadyTold.length ? alreadyTold.map(t => `- ${t}`).join('\n') : '- nothing',
    '',
    'WHERE THINGS STAND (lasting facts, last 30 days):',
    situation.length ? situation.map(s => `- ${s}`).join('\n') : '- nothing unusual',
    '',
    'COMPUTED CHANGES — NOTABLE (big enough to matter on their own):',
    notable.length ? notable.map(s => `- ${s.what}`).join('\n') : '- none',
    '',
    'COMPUTED CHANGES — not notable (context only):',
    other.length ? other.map(s => `- ${s.what}`).join('\n') : '- none',
    '',
    subs
      ? `SUBSCRIPTIONS: recurring revenue now ${subs.mrr ?? '–'}, 30 days ago ${subs.previousMrr ?? '–'}; ${subs.subscribers ?? '–'} subscribers; ${subs.cancelled30d ?? '–'} cancelled in the last 30 days.`
      : 'SUBSCRIPTIONS: not connected.',
    '',
    'LAST 24 HOURS, by hour:',
    table(p.hourly.labels, p.hourly.metrics, p.currency),
    '',
    'LAST 31 DAYS, by day (ending yesterday):',
    table(p.daily.labels, p.daily.metrics, p.currency),
    '',
    `LAST 13 MONTHS, by month (the last row is this month so far: ${Number(p.monthly.currentMonthDaysElapsed.toFixed(1))} of ${p.monthly.currentMonthDays} days):`,
    table(p.monthly.labels, p.monthly.metrics, p.currency),
    '',
    'TOP SOURCES, visitors last 7 days vs the 7 before:',
    p.sources.length ? p.sources.map(s => `${s.label},${s.last7},${s.prev7}`).join('\n') : '(no traffic tool)',
  ].join('\n')
}

/** What the AI must answer with. */
export const INSIGHTS_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    stable: { type: 'boolean', description: 'True when nothing clears the bar.' },
    insights: {
      type: 'array',
      maxItems: 3,
      items: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          detail: { type: 'string' },
          metric: {
            type: 'string',
            enum: ['visitors', 'signups', 'revenue', 'conversion_rate', 'bounce_rate', 'avg_session_sec', 'pageviews', 'source', 'subscriptions'],
          },
          direction: { type: 'string', enum: ['up', 'down', 'flat'] },
          /** Whether it's good news, by the founder's lights: fewer cancellations is "good". */
          tone: { type: 'string', enum: ['good', 'bad', 'neutral'] },
          importance: { type: 'integer', minimum: 1, maximum: 3 },
        },
        required: ['title', 'detail', 'metric', 'direction', 'tone', 'importance'],
      },
    },
  },
  required: ['stable', 'insights'],
} as const
