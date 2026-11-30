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

export class PosthogApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: unknown,
  ) {
    // Trimmed: this message ends up in server logs, and the body of a
    // self-hosted instance's error page can be arbitrarily large.
    const detail = (typeof body === 'string' ? body : JSON.stringify(body)) ?? ''
    super(`PostHog API error ${status}: ${detail.slice(0, 300)}`)
    this.name = 'PosthogApiError'
  }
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
   */
  private async requestJson<T>(url: string, init?: RequestInit): Promise<T> {
    const res = await safeFetch(
      url,
      {
        ...init,
        headers: {
          ...this.authHeaders(),
          ...(init?.headers as Record<string, string> | undefined),
        },
      },
      { trustedHosts: POSTHOG_CLOUD_HOSTS },
    )

    if (!res.ok) {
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

    return res.json() as Promise<T>
  }

  async getJson<T>(path: string): Promise<T> {
    return this.requestJson<T>(this.projectUrl(path))
  }

  async postJson<T>(path: string, body: unknown): Promise<T> {
    return this.requestJson<T>(this.projectUrl(path), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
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
    return this.postJson<HogqlQueryResult>('/query/', {
      query: values
        ? { kind: 'HogQLQuery', query: hogql, values }
        : { kind: 'HogQLQuery', query: hogql },
    })
  }

  async getEventDefinitions(limit = 200): Promise<PosthogPaginatedResult<PosthogEventDefinitionRow>> {
    return this.getJson(`/event_definitions/?limit=${limit}`)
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
