import {
  IntegrationReauthRequiredException,
  IntegrationUpstreamException,
} from '../common/integration-errors'

const BASE_API = 'https://api.calendly.com'
/**
 * Pages of 100 read per request: 5,000 meetings. Far past any one person's
 * calendar for a range; a stop so a bad `next_page` can't loop forever.
 */
const MAX_EVENT_PAGES = 50

export interface CalendlyMe {
  uri: string
  current_organization: string
}

export interface CalendlyInvitee {
  name: string
  email: string
}

/**
 * Authenticated HTTP client for the Calendly REST API. One instance per
 * access token + connection — never a Nest singleton.
 */
export class CalendlyApiClient {
  constructor(
    private readonly accessToken: string,
    private readonly connectionId: string,
  ) {}

  async getMe(): Promise<CalendlyMe> {
    const res = await fetch(`${BASE_API}/users/me`, {
      headers: { Authorization: `Bearer ${this.accessToken}` },
    })
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      throw new CalendlyApiHttpError('getMe', res.status, body)
    }
    const data = (await res.json()) as { resource: CalendlyMe }
    return data.resource
  }

  async listScheduledEvents(params: {
    userUri: string
    minStartTime: string
    maxStartTime: string
    status?: string
    count?: number
  }): Promise<Record<string, unknown>[]> {
    const url = new URL(`${BASE_API}/scheduled_events`)
    url.searchParams.set('user', params.userUri)
    url.searchParams.set('min_start_time', params.minStartTime)
    url.searchParams.set('max_start_time', params.maxStartTime)
    url.searchParams.set('status', params.status ?? 'active')
    url.searchParams.set('count', String(params.count ?? 100))

    // Calendly pages its answer (100 at most each): a busy month has more.
    const all: Record<string, unknown>[] = []
    let next: string | null = url.toString()
    for (let page = 0; next && page < MAX_EVENT_PAGES; page++) {
      const data = await this.getEventsPage(next)
      all.push(...(data.collection ?? []))
      next = data.pagination?.next_page ?? null
    }
    return all
  }

  private async getEventsPage(
    url: string,
  ): Promise<{ collection: Record<string, unknown>[]; pagination?: { next_page?: string | null } }> {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${this.accessToken}` },
    })

    if (!res.ok) {
      const body = await res.text().catch(() => '')
      if (res.status === 401 || res.status === 403) {
        throw new IntegrationReauthRequiredException(
          'calendly',
          this.connectionId,
          `Calendly API: ${body.slice(0, 200)}`,
        )
      }
      throw new IntegrationUpstreamException(
        'calendly',
        this.connectionId,
        `Calendly API (${res.status}): ${body.slice(0, 200)}`,
      )
    }

    return (await res.json()) as { collection: Record<string, unknown>[]; pagination?: { next_page?: string | null } }
  }

  async listInvitees(eventUuid: string): Promise<CalendlyInvitee[]> {
    // The default page is 20: a group event can have more.
    const res = await fetch(`${BASE_API}/scheduled_events/${eventUuid}/invitees?count=100`, {
      headers: { Authorization: `Bearer ${this.accessToken}` },
    })
    if (!res.ok) return []
    const data = (await res.json()) as { collection: CalendlyInvitee[] }
    return data.collection.map(inv => ({ name: inv.name, email: inv.email }))
  }
}

class CalendlyApiHttpError extends Error {
  constructor(
    readonly operation: string,
    readonly status: number,
    readonly body: string,
  ) {
    super(`Calendly API ${operation} failed (${status})`)
    this.name = 'CalendlyApiHttpError'
  }
}
