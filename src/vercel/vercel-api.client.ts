import { BadGatewayException, Logger, UnauthorizedException } from '@nestjs/common'

const VERCEL_API = 'https://api.vercel.com'
const vercelApiLogger = new Logger('VercelAPI')
/** Pages of 100 read per scope: 1,000 projects. A stop, not a real-world limit. */
const MAX_PAGES = 10
/** Teams whose projects are listed. */
const MAX_TEAMS = 20

type Page<T> = { items: T[]; next: number | null }

/** One scope (personal, or a team) said no to this token. */
class VercelForbidden extends Error {}

/**
 * Authenticated HTTP client for the Vercel API. One instance per token —
 * never a singleton.
 */
export class VercelApiClient {
  constructor(private readonly token: string) {}

  /**
   * Every project the token can see: the personal account's and each
   * team's. Without `teamId` Vercel answers for one scope only, so a token
   * whose projects live in a team would otherwise list nothing.
   */
  async listProjects(): Promise<{ id: string; name: string; teamName?: string }[]> {
    // A token scoped to one team may not be allowed to list teams.
    const teams = await this.listAll<{ id: string; name: string }>('/v2/teams', 'teams').catch(
      err => {
        if (err instanceof VercelForbidden) return []
        throw err
      },
    )
    const scopes: { teamId?: string; teamName?: string }[] = [
      {},
      ...teams.slice(0, MAX_TEAMS).map(t => ({ teamId: t.id, teamName: t.name })),
    ]

    const out = new Map<string, { id: string; name: string; teamName?: string }>()
    let allowed = 0
    for (const scope of scopes) {
      let projects: { id: string; name: string }[]
      try {
        projects = await this.listAll<{ id: string; name: string }>(
          '/v9/projects',
          'projects',
          scope.teamId,
        )
      } catch (err) {
        // A scope this token can't read: the others may still work.
        if (err instanceof VercelForbidden) continue
        throw err
      }
      allowed++
      for (const p of projects) {
        if (!out.has(p.id))
          out.set(p.id, {
            id: p.id,
            name: p.name,
            ...(scope.teamName ? { teamName: scope.teamName } : {}),
          })
      }
    }
    if (allowed === 0) {
      throw new UnauthorizedException(
        "Vercel didn't accept this token. Make sure it's an access token from " +
          'vercel.com/account/tokens with access to the account or team that owns your projects.',
      )
    }
    return [...out.values()]
  }

  /** Every page of a list endpoint (Vercel pages with `until` = `pagination.next`). */
  private async listAll<T>(path: string, key: string, teamId?: string): Promise<T[]> {
    const all: T[] = []
    let until: number | null = null
    for (let page = 0; page < MAX_PAGES; page++) {
      const res: Page<T> = await this.getPage<T>(path, key, teamId, until)
      all.push(...res.items)
      if (res.next == null) break
      until = res.next
    }
    return all
  }

  private async getPage<T>(
    path: string,
    key: string,
    teamId: string | undefined,
    until: number | null,
  ): Promise<Page<T>> {
    const url = new URL(`${VERCEL_API}${path}`)
    url.searchParams.set('limit', '100')
    if (teamId) url.searchParams.set('teamId', teamId)
    if (until != null) url.searchParams.set('until', String(until))

    let res: Response
    try {
      res = await fetch(url.toString(), { headers: { Authorization: `Bearer ${this.token}` } })
    } catch (err) {
      vercelApiLogger.warn(`Vercel API ${path} network error: ${String(err)}`)
      throw new BadGatewayException("Couldn't reach Vercel. Try again in a moment.")
    }

    if (!res.ok) {
      const body: unknown = await res.json().catch(() => ({}))
      vercelApiLogger.warn(
        `Vercel API ${path} ${res.status}: ${JSON.stringify(body).slice(0, 300)}`,
      )
      if (res.status === 401 || res.status === 403)
        throw new VercelForbidden(`Vercel ${res.status}`)
      throw new BadGatewayException("Couldn't reach Vercel. Try again in a moment.")
    }

    const data = (await res.json()) as Record<string, unknown> & {
      pagination?: { next?: number | null }
    }
    const items = Array.isArray(data[key]) ? (data[key] as T[]) : []
    return { items, next: data.pagination?.next ?? null }
  }
}
