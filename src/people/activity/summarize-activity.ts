import type { LivePosthogEvent } from '../live/posthog-live-events'

/**
 * Turns raw PostHog events into what a person's history shows: one row per
 * visit (its pages packed into `steps`) and one row per custom event. This
 * is what Databerry stores for active people, and how a live read is
 * shaped too, so the dialog looks the same either way.
 */

/** The event key a summarised visit goes by. */
export const VISIT_EVENT_KEY = '$visit'
/** Pages kept per visit; `pageCount` still counts them all. */
export const MAX_VISIT_STEPS = 100
/** Without a session id, a quiet gap longer than this starts a new visit. */
const VISIT_GAP_MS = 30 * 60 * 1000

export interface VisitStep {
  /** ISO 8601, UTC. */
  at: string
  path: string
  durationMs: number | null
}

export interface ActivityRow {
  /** 'visit:<session id>' or 'event:<event uuid>' — unique per connection. */
  activityKey: string
  kind: 'visit' | 'event'
  distinctId: string
  occurredAt: string
  endedAt: string | null
  eventKey: string
  label: string
  properties: Record<string, unknown>
}

const isPage = (e: LivePosthogEvent) => e.eventKey === '$pageview' || e.eventKey === '$pageleave'

export function summarizeActivity(events: LivePosthogEvent[]): ActivityRow[] {
  const sorted = [...events].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt))
  const out: ActivityRow[] = []

  // Page views → visits, by session; without one, by person and a quiet gap.
  const groups = new Map<string, LivePosthogEvent[]>()
  const lastAtByOpenGroup = new Map<string, { key: string; at: number }>()
  for (const e of sorted) {
    if (!isPage(e)) continue
    let key: string
    if (e.sessionId) {
      key = `visit:${e.sessionId}`
    } else {
      const at = Date.parse(e.occurredAt)
      const open = lastAtByOpenGroup.get(e.distinctId)
      key = open && at - open.at <= VISIT_GAP_MS ? open.key : `visit:nosession:${e.id}`
      lastAtByOpenGroup.set(e.distinctId, { key, at })
    }
    const group = groups.get(key)
    if (group) group.push(e)
    else groups.set(key, [e])
  }
  for (const [key, group] of groups) {
    const steps: VisitStep[] = []
    for (const e of group) {
      const path = typeof e.properties.path === 'string' ? e.properties.path : '/'
      if (e.eventKey === '$pageleave') {
        // Closes the matching page: that's how long they stayed on it.
        for (let i = steps.length - 1; i >= 0; i--) {
          if (steps[i].path === path && steps[i].durationMs == null) {
            steps[i].durationMs = Math.max(0, Date.parse(e.occurredAt) - Date.parse(steps[i].at))
            break
          }
        }
        continue
      }
      // A reload of the same page isn't a new step.
      if (steps[steps.length - 1]?.path === path) continue
      steps.push({ at: e.occurredAt, path, durationMs: null })
    }
    if (steps.length === 0) continue
    out.push(
      visitRow(key, group[0].distinctId, group[0].occurredAt, group[group.length - 1].occurredAt, steps, steps.length, group[0].sessionId),
    )
  }

  for (const e of sorted) {
    if (isPage(e)) continue
    out.push({
      activityKey: `event:${e.id}`,
      kind: 'event',
      distinctId: e.distinctId,
      occurredAt: e.occurredAt,
      endedAt: null,
      eventKey: e.eventKey,
      label: e.label,
      properties: e.sessionId ? { ...e.properties, sessionId: e.sessionId } : e.properties,
    })
  }
  return out.sort((a, b) => b.occurredAt.localeCompare(a.occurredAt))
}

function visitRow(
  activityKey: string,
  distinctId: string,
  occurredAt: string,
  endedAt: string,
  steps: VisitStep[],
  pageCount: number,
  sessionId: string | undefined,
): ActivityRow {
  return {
    activityKey,
    kind: 'visit',
    distinctId,
    occurredAt,
    endedAt,
    eventKey: VISIT_EVENT_KEY,
    label: 'Visit',
    properties: {
      ...(sessionId ? { sessionId } : {}),
      pageCount,
      steps: steps.slice(0, MAX_VISIT_STEPS),
    },
  }
}

/**
 * A visit read again later (it was still going at the last sync, or the
 * new read started part-way through it): keep the pages of both.
 */
export function mergeVisits(stored: ActivityRow, fresh: ActivityRow): ActivityRow {
  const stepsOf = (r: ActivityRow) => (Array.isArray(r.properties.steps) ? (r.properties.steps as VisitStep[]) : [])
  const byKey = new Map<string, VisitStep>()
  for (const s of [...stepsOf(stored), ...stepsOf(fresh)]) {
    const k = `${s.at}|${s.path}`
    const seen = byKey.get(k)
    // The later read may know how long they stayed.
    byKey.set(k, seen && seen.durationMs != null ? seen : s)
  }
  const steps = [...byKey.values()].sort((a, b) => a.at.localeCompare(b.at))
  const storedCount = Number(stored.properties.pageCount) || stepsOf(stored).length
  const added = steps.length - stepsOf(stored).length
  const endedAt = [stored.endedAt, fresh.endedAt].filter((x): x is string => !!x).sort().pop() ?? null
  return visitRow(
    stored.activityKey,
    stored.distinctId,
    stored.occurredAt < fresh.occurredAt ? stored.occurredAt : fresh.occurredAt,
    endedAt ?? fresh.occurredAt,
    steps,
    Math.max(storedCount + Math.max(added, 0), steps.length),
    (stored.properties.sessionId ?? fresh.properties.sessionId) as string | undefined,
  )
}
