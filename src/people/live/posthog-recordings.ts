import { gunzipSync } from 'node:zlib'
import * as zlib from 'node:zlib'
import type { PosthogApiClient } from '../../posthog/posthog-api.client'

/**
 * Reading a person's session recordings from PostHog, and turning PostHog's
 * stored recording data back into plain rrweb events the dashboard can play.
 *
 * The format follows PostHog's own player (`common/replay-shared` in the
 * PostHog repo): each stored line is `[windowId, event]` or
 * `{ window_id, data: [event…] }`, and posthog-js compresses the heavy parts
 * of some events (`cv: '2024-10'`) as gzip (or zstd) bytes in a latin1 string.
 */

/** How far back to list recordings. PostHog keeps them 30–90 days on most plans. */
const RECORDINGS_LOOKBACK = '-90d'
/** A person can carry many distinct ids; PostHog's filter only needs a bounded list. */
const MAX_DISTINCT_IDS = 100
/** PostHog lets a personal API key read at most this many blob keys per request. */
export const MAX_BLOB_KEYS_PER_REQUEST = 20
/** A decompressed field bigger than this is skipped rather than held in memory. */
const MAX_EXPANDED_FIELD_BYTES = 64 * 1024 * 1024

/** rrweb event types and incremental sources that posthog-js compresses. */
const FULL_SNAPSHOT = 2
const INCREMENTAL_SNAPSHOT = 3
const SOURCE_MUTATION = 0
const SOURCE_STYLE_SHEET_RULE = 8

export interface PersonRecording {
  /** PostHog's session id; also the recording id. */
  id: string
  connectionId: string
  /** The PostHog distinct_id it was recorded under. */
  distinctId: string
  startTime: string
  endTime: string
  /** Seconds. */
  duration: number
  activeSeconds: number | null
  clickCount: number | null
  keypressCount: number | null
  consoleErrorCount: number | null
  startUrl: string | null
  /** `web` plays here; `mobile` recordings need PostHog's own player. */
  source: 'web' | 'mobile'
  ongoing: boolean
}

export interface RecordingSource {
  blobKey: number
  startTime: string | null
  endTime: string | null
}

/** One rrweb event, labelled with the browser tab (window) it came from. */
export type ReplayEvent = Record<string, unknown> & { windowId: string; timestamp: number }

interface PosthogRecordingRow {
  id: string
  distinct_id?: string | null
  start_time: string
  end_time: string
  recording_duration?: number
  active_seconds?: number | null
  click_count?: number | null
  keypress_count?: number | null
  console_error_count?: number | null
  start_url?: string | null
  snapshot_source?: string | null
  ongoing?: boolean | null
}

/** A recording id goes into a URL path, so only PostHog's id characters pass. */
export function isValidRecordingId(id: string): boolean {
  return /^[A-Za-z0-9_-]{1,100}$/.test(id)
}

/** The person's recordings, newest first. */
export async function fetchRecordingsForDistinctIds(
  client: PosthogApiClient,
  connectionId: string,
  distinctIds: string[],
  limit: number,
): Promise<PersonRecording[]> {
  if (distinctIds.length === 0) return []
  return fetchRecordings(client, connectionId, limit, distinctIds.slice(0, MAX_DISTINCT_IDS))
}

/** The project's latest recordings, of anyone, newest first. */
export async function fetchRecentRecordings(
  client: PosthogApiClient,
  connectionId: string,
  limit: number,
): Promise<PersonRecording[]> {
  return fetchRecordings(client, connectionId, limit)
}

async function fetchRecordings(
  client: PosthogApiClient,
  connectionId: string,
  limit: number,
  distinctIds?: string[],
): Promise<PersonRecording[]> {
  const res = await client.postJson<{ results?: PosthogRecordingRow[] }>('/query/', {
    query: {
      kind: 'RecordingsQuery',
      ...(distinctIds && { distinct_ids: distinctIds }),
      date_from: RECORDINGS_LOOKBACK,
      order: 'start_time',
      order_direction: 'DESC',
      limit,
    },
  })
  return (res.results ?? []).map(r => ({
    id: r.id,
    connectionId,
    distinctId: r.distinct_id ?? '',
    startTime: r.start_time,
    endTime: r.end_time,
    duration: Math.round(r.recording_duration ?? 0),
    activeSeconds: r.active_seconds ?? null,
    clickCount: r.click_count ?? null,
    keypressCount: r.keypress_count ?? null,
    consoleErrorCount: r.console_error_count ?? null,
    startUrl: r.start_url ?? null,
    source: r.snapshot_source === 'mobile' ? 'mobile' : 'web',
    ongoing: !!r.ongoing,
  }))
}

/**
 * Is "Record user sessions" on in the PostHog project? `null` when PostHog
 * doesn't say (an older self-hosted version): then we don't claim either way.
 */
export async function fetchRecordingEnabled(client: PosthogApiClient): Promise<boolean | null> {
  const project = await client.getJson<{ session_recording_opt_in?: unknown }>('/')
  return typeof project.session_recording_opt_in === 'boolean' ? project.session_recording_opt_in : null
}

/** The blocks a recording is stored in, in order. */
export async function fetchRecordingSources(
  client: PosthogApiClient,
  recordingId: string,
): Promise<RecordingSource[]> {
  const res = await client.getJson<{
    sources?: { source: string; blob_key: string | null; start_timestamp: string | null; end_timestamp: string | null }[]
  }>(`/session_recordings/${recordingId}/snapshots/?blob_v2=true`)
  return (res.sources ?? [])
    .filter(s => s.source === 'blob_v2' && s.blob_key != null && /^\d+$/.test(s.blob_key))
    .map(s => ({
      blobKey: Number(s.blob_key),
      startTime: s.start_timestamp,
      endTime: s.end_timestamp,
    }))
    .sort((a, b) => a.blobKey - b.blobKey)
}

/** The rrweb events stored in blocks `start`…`end` (inclusive). */
export async function fetchRecordingEvents(
  client: PosthogApiClient,
  recordingId: string,
  start: number,
  end: number,
): Promise<ReplayEvent[]> {
  const text = await client.getText(
    `/session_recordings/${recordingId}/snapshots/?source=blob_v2&start_blob_key=${start}&end_blob_key=${end}`,
    120_000,
  )
  return parseSnapshotLines(text)
}

/** JSON lines → rrweb events, decompressed, oldest first. Bad lines are skipped. */
export function parseSnapshotLines(text: string): ReplayEvent[] {
  const events: ReplayEvent[] = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    for (const { windowId, event } of eventsOfLine(parsed)) {
      const plain = decompressEvent(event)
      const timestamp = Number(plain.timestamp)
      if (!Number.isFinite(timestamp)) continue
      events.push({ ...plain, windowId, timestamp })
    }
  }
  return events.sort((a, b) => a.timestamp - b.timestamp)
}

function eventsOfLine(line: unknown): { windowId: string; event: Record<string, unknown> }[] {
  if (Array.isArray(line)) {
    const [windowId, event] = line as [unknown, unknown]
    return isObject(event) ? [{ windowId: String(windowId ?? ''), event }] : []
  }
  if (!isObject(line)) return []
  if ('type' in line && 'timestamp' in line) {
    return [{ windowId: String(line.windowId ?? line.window_id ?? ''), event: line }]
  }
  const windowId = String(line.window_id ?? line.windowId ?? '')
  const data = Array.isArray(line.data) ? line.data : []
  return data.filter(isObject).map(event => ({ windowId, event }))
}

/** Undo posthog-js's `2024-10` compression; anything else passes through. */
export function decompressEvent(event: Record<string, unknown>): Record<string, unknown> {
  if (event.cv !== '2024-10') return event
  const { cv: _cv, ...rest } = event
  try {
    if (event.type === FULL_SNAPSHOT && typeof event.data === 'string') {
      return { ...rest, data: unzip(event.data) }
    }
    if (event.type === INCREMENTAL_SNAPSHOT && isObject(event.data)) {
      const data = event.data
      if (data.source === SOURCE_STYLE_SHEET_RULE) {
        return { ...rest, data: { ...data, adds: unzip(data.adds), removes: unzip(data.removes) } }
      }
      if (data.source === SOURCE_MUTATION && 'texts' in data) {
        return {
          ...rest,
          data: {
            ...data,
            adds: unzip(data.adds) ?? [],
            removes: unzip(data.removes) ?? [],
            texts: unzip(data.texts) ?? [],
            attributes: unzip(data.attributes) ?? [],
          },
        }
      }
    }
  } catch {
    // A field that won't unpack: keep the event as it was, like PostHog's player.
  }
  return event
}

type ZstdZlib = { zstdDecompressSync?: (buf: Buffer, opts?: object) => Buffer }

function unzip(value: unknown): unknown {
  if (typeof value !== 'string' || !value) return undefined
  const raw = Buffer.from(value, 'latin1')
  let out: Buffer
  if (raw[0] === 0x1f && raw[1] === 0x8b) {
    out = gunzipSync(raw, { maxOutputLength: MAX_EXPANDED_FIELD_BYTES })
  } else if (raw[0] === 0x28 && raw[1] === 0xb5 && raw[2] === 0x2f && raw[3] === 0xfd) {
    // zstd is in Node's zlib from 22.15; older runtimes can't play these fields.
    const zstd = (zlib as unknown as ZstdZlib).zstdDecompressSync
    if (!zstd) throw new Error('zstd not supported by this Node version')
    out = zstd(raw, { maxOutputLength: MAX_EXPANDED_FIELD_BYTES })
  } else {
    throw new Error('compressed field is neither gzip nor zstd')
  }
  return JSON.parse(out.toString('utf8'))
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}
