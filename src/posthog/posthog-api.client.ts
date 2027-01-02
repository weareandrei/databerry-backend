import { POSTHOG_CLOUD_HOSTS, safeFetch } from '../common/safe-outbound-url'

export interface PosthogClientCredentials {
  apiKey: string
  projectId: string
  host: string
}

export interface HogqlQueryResult {
  results?: unknown[][]
}

export interface PosthogEventDefinitionRow {
  id: string
  name: string
  volume_30_day: number | null
  last_seen_at: string | null
}

export interface PosthogEventRow {
  event: string
  properties: Record<string, unknown>
}

export interface PosthogPersonRow {
  id: string | number
  distinct_ids?: string[]
  properties?: Record<string, unknown>
  created_at?: string
}

export interface PosthogPaginatedResult<T> {
  results?: T[]
  next?: string | null
}

/**
 * Why a PostHog call failed, in terms the UI can act on:
 *   - invalid_key        — 401: key deleted, rotated, mistyped, or from the other region
 *   - missing_permission — 403 naming a scope: the key lacks e.g. `query:read`
 *   - no_project_access  — any other 403: the key can't see this project
 *   - project_not_found  — 404: project deleted, or the id belongs to the other region
 *   - rate_limited       — 429 (also after our one retry)
 *   - timeout            — PostHog didn't answer in time (a heavy query on a big project)
 *   - bad_query          — 400: PostHog refused the query itself (our bug, or a bad event name)
 *   - unreachable        — network / DNS / host not allowed
 *   - upstream_error     — 5xx and anything else
 */
export type PosthogErrorReason =
  | 'invalid_key'
  | 'missing_permission'
  | 'no_project_access'
  | 'project_not_found'
  | 'rate_limited'
  | 'timeout'
  | 'bad_query'
  | 'unreachable'
  | 'upstream_error'

const REASON_MESSAGES: Record<PosthogErrorReason, string> = {
  invalid_key:
    "PostHog didn't accept the API key. It may have been deleted or rotated, or it belongs to the " +
    'other region (US vs. EU). Paste a new personal API key.',
  missing_permission:
    'The PostHog API key is missing a permission Foxpanel needs. Create a personal API key with ' +
    'read access to Query, Person, Event definition and Project.',
  no_project_access:
    "The PostHog API key can't read this project. Give the key access to it, or pick another project.",
  project_not_found:
    "PostHog couldn't find this project. It may have been deleted, or it's in the other region " +
    '(US vs. EU). Pick the project again.',
  rate_limited: 'PostHog is rate-limiting requests right now. Data will load again in a minute.',
  timeout: 'PostHog took too long to answer. Try a shorter date range, or try again in a moment.',
  bad_query: 'PostHog refused the query.',
  unreachable: "Couldn't reach PostHog. Check the host / region of this connection.",
  upstream_error: 'PostHog returned an error. Try again in a moment.',
}

export function posthogReasonFor(status: number, body: unknown): PosthogErrorReason {
  const detail = errorDetail(body) ?? ''
  if (status === 401) return 'invalid_key'
  if (status === 403) {
    // "API key missing required scope 'query:read'" names a scope (even
    // `project:read`); "…does not have access to the requested project" doesn't.
    if (/\bscope\b/i.test(detail)) return 'missing_permission'
    return /permission/i.test(detail) && !/project/i.test(detail)
      ? 'missing_permission'
      : 'no_project_access'
  }
  if (status === 404) return 'project_not_found'
  if (status === 429) return 'rate_limited'
  if (status === 408 || status === 504) return 'timeout'
  if (status === 400) return 'bad_query'
  if (status === 0) return 'unreachable'
  return 'upstream_error'
}

/** PostHog's own `detail` string from an error body (DRF shape), if any. */
function errorDetail(body: unknown): string | null {
  const detail = (body as { detail?: unknown } | null)?.detail
  return typeof detail === 'string' && detail ? detail : null
}

export class PosthogApiError extends Error {
  /** What went wrong, for the UI to branch on — see `PosthogErrorReason`. */
  readonly reason: PosthogErrorReason

  constructor(
    readonly status: number,
    readonly body: unknown,
    reason?: PosthogErrorReason,
  ) {
    // Trimmed: this message ends up in server logs, and the body of a
    // self-hosted instance's error page can be arbitrarily large.
    const detail = (typeof body === 'string' ? body : JSON.stringify(body)) ?? ''
    super(`PostHog API error ${status}: ${detail.slice(0, 300)}`)
    this.name = 'PosthogApiError'
    this.reason = reason ?? posthogReasonFor(status, body)
  }

  /**
   * A sentence the user can act on. PostHog's own `detail` is appended for
   * a missing permission (it names the scope) — it never contains the key.
   */
  get userMessage(): string {
    const base = REASON_MESSAGES[this.reason]
    const detail = errorDetail(this.body)
    if ((this.reason === 'missing_permission' || this.reason === 'bad_query') && detail) {
      return `${base} PostHog says: "${detail.slice(0, 200)}"`
    }
    return base
  }
}

/** The reason + user message of any error thrown by a PostHog call. */
export function describePosthogError(err: unknown): { reason: PosthogErrorReason; message: string } {
  if (err instanceof PosthogApiError) return { reason: err.reason, message: err.userMessage }
  return { reason: 'upstream_error', message: REASON_MESSAGES.upstream_error }
}

/** HogQL can legitimately run for a while on a big project; past this the request is dropped. */
const QUERY_TIMEOUT_MS = 60_000
/** Every other endpoint (lists, persons pages) answers fast or not at all. */
const DEFAULT_TIMEOUT_MS = 30_000
/** Longest `Retry-After` we wait out once; longer means "come back later" → fail now. */
const MAX_RETRY_WAIT_MS = 5_000
/** Statuses worth one retry: rate limit / concurrency limit and transient gateway errors. */
const RETRY_STATUSES = new Set([429, 502, 503, 504])

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** Seconds (or an HTTP date) from `Retry-After`, as ms; default 1 s. */
function retryAfterMs(res: Response): number {
  const raw = res.headers?.get?.('retry-after')
  if (!raw) return 1_000
  const secs = Number(raw)
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000)
  const at = Date.parse(raw)
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : 1_000
}

export class PosthogApiClient {
  constructor(private readonly credentials: PosthogClientCredentials) {}

  private authHeaders(extra?: Record<string, string>): Record<string, string> {
    return { Authorization: `Bearer ${this.credentials.apiKey}`, ...extra }
  }

  private projectBaseUrl(): string {
    return `${this.credentials.host.replace(/\/$/, '')}/api/projects/${this.credentials.projectId}`
  }

  projectUrl(path: string): string {
    const normalized = path.startsWith('/') ? path : `/${path}`
    return `${this.projectBaseUrl()}${normalized}`
  }

  /**
   * The host is user-supplied (self-hosted PostHog), so requests go through
   * `safeFetch`: PostHog Cloud hosts are trusted as-is, anything else must
   * be https and resolve to public addresses, and redirects are re-checked.
   *
   * Every request has a timeout, and a 429 / 502-504 is retried ONCE after
   * a short wait (PostHog's query API also answers 429 when too many
   * queries run at once — the overview fires several together). Never more:
   * a key that keeps failing must fail fast, not pile up retries.
   */
  private async requestJson<T>(
    url: string,
    init?: RequestInit,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    asText = false,
  ): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      let res: Response
      try {
        res = await safeFetch(
          url,
          {
            ...init,
            headers: {
              ...this.authHeaders(),
              ...(init?.headers as Record<string, string> | undefined),
            },
            signal: AbortSignal.timeout(timeoutMs),
          },
          { trustedHosts: POSTHOG_CLOUD_HOSTS },
        )
      } catch (err) {
        const name = (err as { name?: string } | null)?.name
        if (name === 'TimeoutError' || name === 'AbortError') {
          throw new PosthogApiError(504, `timed out after ${timeoutMs / 1000}s`, 'timeout')
        }
        throw new PosthogApiError(0, String(err).slice(0, 200), 'unreachable')
      }

      if (res.ok) {
        // A misconfigured self-hosted host can answer 200 with an HTML page.
        try {
          return (asText ? await res.text() : await res.json()) as T
        } catch (err) {
          if ((err as { name?: string } | null)?.name === 'TimeoutError') {
            throw new PosthogApiError(504, `timed out after ${timeoutMs / 1000}s`, 'timeout')
          }
          throw new PosthogApiError(502, 'response was not JSON', 'upstream_error')
        }
      }

      const wait = retryAfterMs(res)
      if (attempt === 0 && RETRY_STATUSES.has(res.status) && wait <= MAX_RETRY_WAIT_MS) {
        await res.body?.cancel().catch(() => undefined)
        await sleep(wait)
        continue
      }

      const text = await res.text().catch(() => '')
      let body: unknown = text
      if (text) {
        try {
          body = JSON.parse(text)
        } catch {
          body = text
        }
      }
      throw new PosthogApiError(res.status, body)
    }
  }

  async getJson<T>(path: string): Promise<T> {
    return this.requestJson<T>(this.projectUrl(path))
  }

  /** A GET whose answer isn't JSON (recording snapshots come as JSON lines). */
  async getText(path: string, timeoutMs?: number): Promise<string> {
    return this.requestJson<string>(this.projectUrl(path), undefined, timeoutMs, true)
  }

  async postJson<T>(path: string, body: unknown, timeoutMs?: number): Promise<T> {
    return this.requestJson<T>(
      this.projectUrl(path),
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
      timeoutMs,
    )
  }

  async patchJson<T>(path: string, body: unknown): Promise<T> {
    return this.requestJson<T>(this.projectUrl(path), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  }

  /**
   * Run a HogQL query. Put every user-controlled value (event names,
   * paths, dates…) in `values` and reference it as `{name}` in the query —
   * PostHog substitutes it as a typed constant, so it can never break out
   * of the query. See `posthog/QUERYING.md` for the rest of the rules
   * (aggregate in PostHog, explicit LIMIT, bounded time range).
   */
  async queryHogql(hogql: string, values?: Record<string, unknown>): Promise<HogqlQueryResult> {
    return this.postJson<HogqlQueryResult>(
      '/query/',
      {
        query: values
          ? { kind: 'HogQLQuery', query: hogql, values }
          : { kind: 'HogQLQuery', query: hogql },
      },
      QUERY_TIMEOUT_MS,
    )
  }

  async getEventDefinitions(limit = 200): Promise<PosthogPaginatedResult<PosthogEventDefinitionRow>> {
    return this.getJson(`/event_definitions/?limit=${limit}`)
  }

  /**
   * Event definitions across pages, up to `maxItems`. A big project has
   * hundreds of events, and the one a user wants (their sign-up event) can
   * sit past the first page. `truncated` says there were more than we read.
   */
  async getAllEventDefinitions(
    maxItems = 1000,
  ): Promise<{ results: PosthogEventDefinitionRow[]; truncated: boolean }> {
    const pageSize = 200
    const results: PosthogEventDefinitionRow[] = []
    let next: string | null = this.projectUrl(`/event_definitions/?limit=${pageSize}`)
    while (next && results.length < maxItems) {
      const page: PosthogPaginatedResult<PosthogEventDefinitionRow> =
        await this.requestJson(next)
      results.push(...(page.results ?? []))
      // `next` comes from the response body: keep only its path + query.
      next = page.next ? this.rerootOnHost(page.next) : null
      if ((page.results ?? []).length === 0) next = null
    }
    return { results: results.slice(0, maxItems), truncated: next != null || results.length > maxItems }
  }

  async getEvents(params: {
    limit?: number
    after?: string
  }): Promise<PosthogPaginatedResult<PosthogEventRow>> {
    const limit = params.limit ?? 1000
    const after = params.after ? `&after=${encodeURIComponent(params.after)}` : ''
    return this.getJson(`/events/?limit=${limit}${after}`)
  }

  /**
   * One page of persons. `next` is a `next` value from a previous page (or a
   * persisted cursor): only its path + query are used, re-rooted on the
   * configured host, so the API key is never sent to a host taken from a
   * response body or the DB.
   */
  async getPersonsPage(
    next?: string | null,
    limit = 100,
  ): Promise<PosthogPaginatedResult<PosthogPersonRow>> {
    const url = next ? this.rerootOnHost(next) : this.projectUrl(`/persons/?limit=${limit}`)
    return this.requestJson<PosthogPaginatedResult<PosthogPersonRow>>(url)
  }

  /** `https://other/api/x?y` (or `/api/x?y`) → `<configured host>/api/x?y`. */
  rerootOnHost(urlOrPath: string): string {
    const u = new URL(urlOrPath, 'http://placeholder.invalid')
    return `${this.credentials.host.replace(/\/$/, '')}${u.pathname}${u.search}`
  }

  async createHogFunction(payload: unknown): Promise<{ id: string }> {
    return this.postJson('/hog_functions/', payload)
  }

  async deleteHogFunction(hogFunctionId: string): Promise<void> {
    await this.patchJson(`/hog_functions/${hogFunctionId}/`, { deleted: true })
  }
}
