import { Injectable, Logger } from '@nestjs/common'
import { PeopleRepository } from '../people.repository'
import { PeopleMatchingService } from '../people-matching.service'
import { PeopleSyncStatus } from '../sync-status'
import { getPosthogCredentials, PosthogCredentialsService } from '../../posthog/connection/credentials'
import { PosthogApiClient } from '../../posthog/posthog-api.client'
import { toIsoUtc } from '../live/posthog-live-events'
import { parsePersonsCursor, serializePersonsCursor } from './posthog-persons-cursor'
import { PeopleActivityService } from '../activity/people-activity.service'

/**
 * PostHog → people sync. Pulls every person from a PostHog project and feeds each into the
 * matcher. A PostHog person carries:
 *   - one or more `distinct_ids` → each becomes a `posthog`
 *     identifier (this is what makes phone+PC merge once the SDK or
 *     a login links their distinct_ids), AND
 *   - `properties.email` / `.name` when the app called
 *     `posthog.identify(email)`.
 *
 * The EMAIL is the cross-platform bridge: when a PostHog person and
 * a Stripe customer share an email, the matcher auto-merges them
 * into one person — the whole point of the identity graph. People
 * with no email stay PostHog-only until the SDK supplies a bridge.
 *
 * Events are mostly NOT copied: the timeline reads them from PostHog when
 * it opens (`live/posthog-live-events.ts`). This sync keeps who is who —
 * people, their distinct_ids and a "last seen" time — and then tops up the
 * summarised history of active, identified people (`activity/`).
 *
 * Re-runnable + idempotent, same as the Stripe sync.
 */
@Injectable()
export class PosthogSync {
  private readonly logger = new Logger(PosthogSync.name)

  constructor(
    private readonly posthogCredentialsService: PosthogCredentialsService,
    private readonly peopleRepository: PeopleRepository,
    private readonly matching: PeopleMatchingService,
    private readonly activity: PeopleActivityService,
  ) {}

  /**
   * Sync people for one PostHog connection into one project.
   * Returns the count of persons processed.
   */
  async sync(
    connectionId: string,
    projectId: string,
    userId: string,
  ): Promise<{ processed: number }> {
    const creds = await getPosthogCredentials(connectionId, this.posthogCredentialsService)
    if (!creds) throw new Error('PostHog credentials not found')
    const client = new PosthogApiClient(creds)

    let processed = 0 // SUCCESSFUL upserts (not attempts)
    let firstError: string | null = null
    // PostHog paginates with a fully-formed `next` URL. A run follows
    // `next` for at most MAX_PAGES pages (100 × 100 = 10k persons); if the
    // scan isn't finished, the `next` position is persisted in
    // `connection_sync_state.cursor` and the following run resumes from it
    // instead of re-reading the first 10k persons forever. Once a scan
    // reaches the end the cursor is cleared, so the next run starts a fresh
    // pass (picking up new persons and changed properties).
    const MAX_PAGES = 100
    const resumeFrom = await this.readPersonsCursor(connectionId, projectId, userId)
    let nextUrl: string | null = resumeFrom
    let scanComplete = false

    // TRUE last-activity per distinct_id, in ONE HogQL pass (mirrors the
    // Users view's `max(timestamp)` pattern). This is what fixes "last
    // seen" — a person's `created_at` is FIRST-seen and never advances,
    // so daily users were stuck showing the day they first appeared.
    // Best-effort: if the query fails we fall back to first-seen.
    //
    // Incremental: once a full pass is done, only activity since the last
    // check is fetched — `last_seen_at` only ever moves forward, so anyone
    // quiet since then keeps the time we already have. A first run, or a
    // scan still working through a large persons list, looks back a year.
    let lastSeenByDid = new Map<string, string>()
    try {
      const since = resumeFrom ? null : await this.readLastSyncedAt(connectionId, userId)
      lastSeenByDid = await this.fetchLastSeenByDistinctId(client, since)
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      this.logger.warn(`PostHog last-seen query failed; using first-seen: ${detail}`)
    }

    for (let page = 0; page < MAX_PAGES; page++) {
      let json: Awaited<ReturnType<PosthogApiClient['getPersonsPage']>>
      try {
        json = await client.getPersonsPage(nextUrl)
      } catch (err) {
        // A saved cursor can go stale (PostHog cursors expire). Restart the
        // scan from the top once rather than failing the whole sync.
        if (page === 0 && resumeFrom) {
          this.logger.warn(`PostHog persons cursor rejected, restarting scan: ${String(err).slice(0, 200)}`)
          nextUrl = null
          json = await client.getPersonsPage(null)
        } else {
          throw err
        }
      }
      const persons = json.results ?? []
      if (persons.length === 0) {
        scanComplete = true
        break
      }

      for (const person of persons) {
        try {
          await this.ingestPerson(userId, projectId, connectionId, person, lastSeenByDid)
          processed++
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err)
          if (!firstError) firstError = detail
          this.logger.warn(`Skipped PostHog person ${person.id}: ${detail}`)
        }
      }

      nextUrl = json.next ?? null
      if (!nextUrl) {
        scanComplete = true
        break
      }
    }

    // Attempted persons but NONE succeeded → systemic failure (missing
    // `people*` migration, RLS) rather than a few bad rows. Surface it
    // loudly instead of a hollow "success" with zero people.
    if (processed === 0 && firstError) {
      throw new Error(`No PostHog persons could be synced — ${firstError}`)
    }

    await this.markSynced(
      connectionId,
      projectId,
      userId,
      scanComplete ? null : nextUrl,
    )
    // With "last seen" fresh, bring the stored activity of active people up to date.
    await this.activity.refresh(client, connectionId, userId, projectId)
    this.logger.log(
      `PostHog people sync done  connection=${connectionId} project=${projectId} persons=${processed}`,
    )
    return { processed }
  }

  /**
   * Map one PostHog person → one `upsertPerson` call. Every
   * `distinct_id` becomes a `posthog` identifier; email/name come
   * from person properties when present. Skip persons with no
   * distinct_ids AND no email (nothing to match on).
   */
  private async ingestPerson(
    userId: string,
    projectId: string,
    connectionId: string,
    person: PosthogPerson,
    lastSeenByDid: Map<string, string>,
  ): Promise<void> {
    const distinctIds = (person.distinct_ids ?? []).filter(Boolean)
    const props = person.properties ?? {}
    const email = typeof props.email === 'string' ? props.email : null
    const name = typeof props.name === 'string' ? props.name : null

    if (distinctIds.length === 0 && !email) return

    // Display attributes for the Overview "People" table. PostHog sets
    // `$geoip_*` (when geoip is enabled) and `$initial_*` person
    // properties. Precedence MUST match `POSTHOG_SOURCE_EXPR` in
    // hogql-utils.ts (ref → utm_source → referring_domain) — otherwise
    // Product Hunt `?ref=producthunt` traffic (often no HTTP referrer)
    // lands as "direct" here while the Sources panel shows ProductHunt.
    const country =
      typeof props.$geoip_country_code === 'string' ? props.$geoip_country_code : null
    const initialUrl =
      typeof props.$initial_current_url === 'string' ? props.$initial_current_url : null
    const initialSource = normalizeReferrer(
      extractUrlParam(initialUrl, 'ref') ??
        (typeof props.$initial_utm_source === 'string' ? props.$initial_utm_source : null) ??
        (typeof props.$initial_referring_domain === 'string'
          ? props.$initial_referring_domain
          : null),
    )

    // LAST SEEN = the person's most recent event across any of their
    // distinct_ids (from the bulk activity map). `person.created_at` is
    // FIRST-seen, so it's only the fallback when we have no activity
    // signal — never the primary value, or daily users look stale.
    let lastSeenAt: string | null = null
    for (const did of distinctIds) {
      const seen = lastSeenByDid.get(did)
      if (seen && (!lastSeenAt || seen > lastSeenAt)) lastSeenAt = seen
    }
    if (!lastSeenAt && typeof person.created_at === 'string') {
      lastSeenAt = person.created_at
    }

    const identifiers = distinctIds.map(did => ({
      source: 'posthog',
      externalId: did,
      connectionId,
    }))

    // Identity only. Throws on failure — the caller's loop counts
    // successes, logs per-row failures, and escalates an all-failed
    // batch.
    await this.matching.upsertPerson(userId, projectId, {
      identifiers,
      email,
      displayName: name,
      country,
      initialSource,
      lastSeenAt,
    })
  }

  /**
   * Where the previous run's persons scan stopped (a `next` URL), or null
   * to start from the top. Stored as JSON in `connection_sync_state.cursor`
   * together with the project it was scanning for — a cursor from a
   * different project (connection moved) is ignored. Unreadable / corrupt
   * → null (start over), never an error.
   */
  private async readPersonsCursor(
    connectionId: string,
    projectId: string,
    userId: string,
  ): Promise<string | null> {
    const { data, error } = await this.peopleRepository.findSyncCursor(connectionId, userId)
    if (error) {
      this.logger.warn(`Could not read PostHog persons cursor for ${connectionId}: ${error.message}`)
      return null
    }
    return parsePersonsCursor((data as { cursor?: string | null } | null)?.cursor, projectId)
  }

  /** When this connection's people were last pulled, or null before the first time. */
  private async readLastSyncedAt(connectionId: string, userId: string): Promise<Date | null> {
    const { data, error } = await this.peopleRepository.findLastSyncedAt(connectionId, userId)
    if (error) throw new Error(error.message)
    const raw = (data as { last_synced_at?: string | null } | null)?.last_synced_at
    const at = raw ? new Date(raw) : null
    return at && Number.isFinite(at.getTime()) ? at : null
  }

  /**
   * TRUE last-activity time per distinct_id, in ONE HogQL pass (mirrors
   * the Users view's `max(timestamp)` query). Covers activity since `since`
   * (less an hour, for late-arriving events) or, without it, the last 365
   * days; and the `LAST_SEEN_LIMIT` most recently active ids so the
   * aggregation and the response stay bounded on large projects — anyone
   * outside that just falls back to first-seen.
   *
   * Returns Map<distinct_id, ISO-8601 UTC>, timestamps normalised to a
   * single canonical form so downstream comparisons are reliable.
   */
  private async fetchLastSeenByDistinctId(
    client: PosthogApiClient,
    since: Date | null,
  ): Promise<Map<string, string>> {
    const sinceUnix = since ? Math.floor(since.getTime() / 1000) - 3600 : null
    // GROUP BY distinct_id has one row per id ever seen in the window —
    // unbounded on large projects, and PostHog silently capped it at 100
    // rows without a LIMIT. Take the most recently active ids first so the
    // people whose "last seen" actually moves are the ones covered; anyone
    // outside the cap falls back to first-seen, as before.
    const hogql =
      'SELECT distinct_id, max(timestamp) AS last_seen FROM events ' +
      (sinceUnix != null
        ? 'WHERE timestamp > fromUnixTimestamp({sinceUnix}) '
        : 'WHERE timestamp > now() - INTERVAL 365 DAY ') +
      'GROUP BY distinct_id ' +
      `ORDER BY last_seen DESC LIMIT ${LAST_SEEN_LIMIT}`
    let json: { results?: [string, string][] }
    try {
      json = (await client.queryHogql(
        hogql,
        sinceUnix != null ? { sinceUnix } : undefined,
      )) as { results?: [string, string][] }
    } catch (err) {
      throw new Error(`PostHog last-seen query: ${String(err).slice(0, 200)}`)
    }
    const map = new Map<string, string>()
    for (const row of json.results ?? []) {
      const iso = toIsoUtc(row?.[1])
      if (row?.[0] && iso) map.set(row[0], iso)
    }
    return map
  }

  /** Sync bookkeeping — when people were last pulled, and where a large scan stopped. */
  private async markSynced(
    connectionId: string,
    projectId: string,
    userId: string,
    personsNext: string | null,
  ): Promise<void> {
    const payload: Record<string, unknown> = {
      connection_id: connectionId,
      project_id: projectId,
      user_id: userId,
      last_synced_at: new Date().toISOString(),
      // `Backfilling` while the persons scan has a saved cursor — re-
      // triggering resumes it and makes forward progress (the contract in
      // sync-status.ts). `Initialized` once a scan reached the end.
      last_status: personsNext ? PeopleSyncStatus.Backfilling : PeopleSyncStatus.Initialized,
      last_error: null,
      cursor: personsNext ? serializePersonsCursor(personsNext, projectId) : null,
    }

    const { error } = await this.peopleRepository.upsertSyncState(payload)
    if (error) {
      this.logger.warn(`Could not record sync state for ${connectionId}: ${error.message}`)
    }
  }
}

/** Ceiling for the bulk last-seen query (see `fetchLastSeenByDistinctId`). */
const LAST_SEEN_LIMIT = 25000

/**
 * Pull a named query param from a URL string. Used to recover launch-
 * platform tags (`?ref=producthunt`) that PostHog does not promote into
 * `$initial_utm_source`. Returns null when the URL is missing/malformed
 * or the param is absent/empty.
 */
function extractUrlParam(url: string | null, name: string): string | null {
  if (!url) return null
  try {
    const value = new URL(url).searchParams.get(name)
    const trimmed = value?.trim()
    return trimmed ? trimmed : null
  } catch {
    // Relative / non-URL strings — fall back to a query-string scan so
    // we still recover `ref` from values like `/pricing?ref=producthunt`.
    const re = new RegExp(`[?&]${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}=([^&#]*)`, 'i')
    const m = url.match(re)
    if (!m?.[1]) return null
    try {
      const decoded = decodeURIComponent(m[1].replace(/\+/g, ' ')).trim()
      return decoded || null
    } catch {
      return m[1].trim() || null
    }
  }
}

/**
 * Normalise a PostHog referrer/utm/ref value into a clean source label:
 * `$direct` / empty → `direct`; otherwise strip a `www.` prefix and
 * lower-case (so `www.Google.com` → `google.com`). NULL passes through.
 */
function normalizeReferrer(raw: string | null): string | null {
  if (!raw) return null
  const v = raw.trim().toLowerCase()
  if (!v || v === '$direct' || v === '(direct)' || v === '(none)') return 'direct'
  return v.replace(/^www\./, '')
}

/** Minimal shape of the PostHog person fields we consume. */
interface PosthogPerson {
  id: string | number
  distinct_ids?: string[]
  properties?: Record<string, unknown>
  /** PostHog's first-seen timestamp for the person (ISO). */
  created_at?: string
}

