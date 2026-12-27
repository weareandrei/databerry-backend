import { createHash } from 'node:crypto'
import type { PosthogApiClient } from '../../posthog/posthog-api.client'

/**
 * PostHog events for the activity timeline, read live.
 *
 * We used to copy every page view and custom event into `people_events`.
 * That table grew with the customer's traffic, only covered the time since
 * the connection was added, and PostHog does not support /query as an export
 * route. Now Databerry keeps only WHO is who (people + their PostHog
 * distinct_ids) and asks PostHog for the events on screen when a page opens.
 * Each event's distinct_id says whose it is.
 *
 * Results are kept for a few minutes, so moving around the timeline doesn't
 * re-ask PostHog for the same window (its /query limit is 240 a minute and
 * 2,400 an hour per project).
 */

/** One PostHog event, ready to attach to a person. */
export interface LivePosthogEvent {
  /** PostHog's own event uuid. */
  id: string
  distinctId: string
  eventKey: string
  label: string
  /** ISO 8601, UTC. */
  occurredAt: string
  properties: Record<string, unknown>
  /** PostHog's `$session_id` — one visit — when the SDK sent one. */
  sessionId?: string
}

/** A live PostHog event, attached to the Databerry person it belongs to. */
export interface PersonPosthogEvent extends LivePosthogEvent {
  personId: string
  connectionId: string
}

/** How long a fetched window is reused. */
const CACHE_TTL_MS = 3 * 60 * 1000
/** Windows kept at once — oldest go first. */
const CACHE_MAX_ENTRIES = 200
/** Most distinct_ids one person query sends (a person rarely has more than a few). */
export const MAX_PERSON_DISTINCT_IDS = 500

const cache = new Map<string, { at: number; value: Promise<LivePosthogEvent[]> }>()

function cached(key: string, load: () => Promise<LivePosthogEvent[]>): Promise<LivePosthogEvent[]> {
  const now = Date.now()
  const hit = cache.get(key)
  if (hit && now - hit.at < CACHE_TTL_MS) return hit.value
  const value = load()
  cache.set(key, { at: now, value })
  // A failed request must not be reused.
  value.catch(() => {
    if (cache.get(key)?.value === value) cache.delete(key)
  })
  while (cache.size > CACHE_MAX_ENTRIES) {
    cache.delete(cache.keys().next().value!)
  }
  return value
}

// Column 8 is `$session_id` — `run` reads it as `row[8]`. It was missing,
// so no event ever carried its session and visits were never grouped by it.
const COLUMNS =
  'SELECT distinct_id, toString(uuid), event, timestamp, ' +
  'properties.$pathname, properties.$current_url, properties.$el_text, ' +
  'coalesce(properties.provider, properties.login_method, properties.method), ' +
  'properties.$session_id FROM events '
const TIMELINE_EVENTS_ONLY =
  "(event = '$pageview' OR event = '$pageleave' OR NOT startsWith(event, '$'))"

/**
 * Every timeline event in `[from, to)`, oldest first, at most `limit`.
 * The caller asks for one more than it shows to know whether there is more.
 */
export function fetchPosthogEventsInRange(
  client: PosthogApiClient,
  connectionId: string,
  from: Date,
  to: Date,
  limit: number,
): Promise<LivePosthogEvent[]> {
  const fromUnix = Math.floor(from.getTime() / 1000)
  const toUnix = Math.floor(to.getTime() / 1000)
  return cached(`range:${connectionId}:${fromUnix}:${toUnix}:${limit}`, () =>
    run(
      client,
      COLUMNS +
        'WHERE timestamp >= fromUnixTimestamp({fromUnix}) AND timestamp < fromUnixTimestamp({toUnix}) ' +
        `AND ${TIMELINE_EVENTS_ONLY} ORDER BY timestamp ASC LIMIT {limit}`,
      { fromUnix, toUnix, limit },
    ),
  )
}

/**
 * One person's latest timeline events, newest first, across the last two
 * years (PostHog's paid-plan retention; older is usually gone anyway).
 */
export function fetchPosthogEventsForPerson(
  client: PosthogApiClient,
  connectionId: string,
  distinctIds: string[],
  limit: number,
): Promise<LivePosthogEvent[]> {
  const ids = [...new Set(distinctIds)].sort().slice(0, MAX_PERSON_DISTINCT_IDS)
  if (ids.length === 0) return Promise.resolve([])
  const idsKey = createHash('sha1').update(ids.join('\n')).digest('hex')
  return cached(`person:${connectionId}:${idsKey}:${limit}`, () =>
    run(
      client,
      COLUMNS +
        'WHERE has({ids}, distinct_id) AND timestamp > now() - INTERVAL 731 DAY ' +
        `AND ${TIMELINE_EVENTS_ONLY} ORDER BY timestamp DESC LIMIT {limit}`,
      { ids, limit },
    ),
  )
}

/**
 * Timeline events of several people since `from`, oldest first, at most
 * `limit` — for filling Databerry's stored activity (not cached: each call
 * asks for a new window). The caller pages on by the last `occurredAt`.
 */
export function fetchPosthogEventsForIdsSince(
  client: PosthogApiClient,
  distinctIds: string[],
  from: Date,
  limit: number,
): Promise<LivePosthogEvent[]> {
  const ids = [...new Set(distinctIds)]
  if (ids.length === 0) return Promise.resolve([])
  return run(
    client,
    COLUMNS +
      'WHERE has({ids}, distinct_id) AND timestamp >= fromUnixTimestamp64Milli({fromMs}) ' +
      `AND ${TIMELINE_EVENTS_ONLY} ORDER BY timestamp ASC LIMIT {limit}`,
    { ids, fromMs: from.getTime(), limit },
  )
}

async function run(
  client: PosthogApiClient,
  hogql: string,
  values: Record<string, unknown>,
): Promise<LivePosthogEvent[]> {
  let json: { results?: unknown[][] }
  try {
    json = (await client.queryHogql(hogql, values)) as { results?: unknown[][] }
  } catch (err) {
    throw new Error(`PostHog events query: ${String(err).slice(0, 200)}`)
  }
  const out: LivePosthogEvent[] = []
  for (const row of json.results ?? []) {
    const distinctId = asString(row?.[0])
    const id = asString(row?.[1])
    const event = asString(row?.[2])
    const occurredAt = toIsoUtc(asString(row?.[3]))
    if (!distinctId || !id || !event || !occurredAt) continue
    if (!isTimelineEvent(event)) continue
    const sessionId = asString(row?.[8])
    out.push({
      id,
      distinctId,
      eventKey: event,
      label: prettifyEventName(event),
      occurredAt,
      properties: buildPosthogProps(event, {
        pathname: asString(row?.[4]),
        currentUrl: asString(row?.[5]),
        elementText: asString(row?.[6]),
        loginMethod: asString(row?.[7]),
      }),
      ...(sessionId ? { sessionId } : {}),
    })
  }
  return out
}

/**
 * Which PostHog events belong on the activity timeline.
 *   - Custom events (no `$` prefix) → always keep.
 *   - `$pageview` / `$pageleave` → keep (paired as dwell sessions in UI).
 *   - All other `$…` system noise → drop.
 */
const POSTHOG_ALLOWED_SYSTEM_EVENTS = new Set(['$pageview', '$pageleave'])

export function isTimelineEvent(eventKey: string): boolean {
  if (!eventKey.startsWith('$')) return true
  return POSTHOG_ALLOWED_SYSTEM_EVENTS.has(eventKey)
}

/**
 * Normalise a HogQL/ClickHouse timestamp ("2026-06-15 10:30:00",
 * "2026-06-15T10:30:00", optionally zoned) to canonical ISO-8601 UTC.
 * Bare (zoneless) values are treated as UTC — how PostHog stores event
 * timestamps. Returns null on unparseable input.
 */
export function toIsoUtc(raw: string | null | undefined): string | null {
  if (!raw) return null
  let s = String(raw).trim().replace(' ', 'T')
  if (!/[zZ]|[+-]\d{2}:?\d{2}$/.test(s)) s += 'Z'
  const d = new Date(s)
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

/**
 * Turn a raw PostHog event name into a readable timeline label:
 * known `$`-events get curated names; otherwise strip a leading `$`,
 * de-snake/kebab, and sentence-case (`signed_up` → `Signed up`).
 */
export function prettifyEventName(raw: string): string {
  const known: Record<string, string> = {
    $pageview: 'Page view',
    $pageleave: 'Page leave',
    $autocapture: 'Click / interaction',
    $identify: 'Identified',
    $set: 'Profile updated',
    $screen: 'Screen view',
    // "Web vitals" is jargon — call it what it measures.
    $web_vitals: 'Page performance',
  }
  if (known[raw]) return known[raw]
  const cleaned = raw.replace(/^\$/, '').replace(/[_-]+/g, ' ').trim()
  if (!cleaned) return raw
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1)
}

/**
 * Build the curated `properties` we render for a PostHog event,
 * from the specific columns the bulk query selected. Friendly keys the
 * frontend reads directly:
 *   - `path`        — the page visited (pageview / pageleave / click)
 *   - `elementText` — the text of the clicked element (autocapture)
 *   - `method`      — the auth method, for login-type events ("Google")
 */
export function buildPosthogProps(
  event: string,
  cols: {
    pathname?: string
    currentUrl?: string
    elementText?: string
    loginMethod?: string
  },
): Record<string, unknown> {
  const out: Record<string, unknown> = {}

  // Page — the path of whatever URL the event carries (every $pageview
  // has `$current_url`, so this is the "what page" answer).
  const path = cols.pathname ?? pathFromUrl(cols.currentUrl)
  if (path) out.path = path

  // Click — autocapture stores the clicked element's text in `$el_text`.
  if (cols.elementText) {
    out.elementText = cols.elementText.replace(/\s+/g, ' ').trim().slice(0, 80)
  }

  // Login method — only for login / sign-in events; the coalesced
  // candidate is app-specific, so this is best-effort.
  const ev = event.toLowerCase()
  if (((ev.includes('log') && ev.includes('in')) || ev.includes('sign')) && cols.loginMethod) {
    out.method = cols.loginMethod
  }

  return out
}

/** Coerce a HogQL result cell to a non-empty trimmed string, else undefined. */
function asString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v : undefined
}

/** Pathname of a URL (e.g. `/pricing`), or undefined if it won't parse. */
function pathFromUrl(url: string | undefined): string | undefined {
  if (!url) return undefined
  try {
    return new URL(url).pathname || '/'
  } catch {
    return undefined
  }
}

/** Keep the events we can put a person to. */
export function attach(
  events: LivePosthogEvent[],
  personByDid: Map<string, string>,
  connectionId: string,
): PersonPosthogEvent[] {
  const out: PersonPosthogEvent[] = []
  for (const e of events) {
    const personId = personByDid.get(e.distinctId)
    if (personId) out.push({ ...e, personId, connectionId })
  }
  return out
}
