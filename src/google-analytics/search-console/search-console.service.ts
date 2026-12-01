import { Injectable, Logger } from '@nestjs/common'
import { ConnectionScopeService } from '../../connections/connection-scope'
import { ProjectsRepository } from '../../projects/projects.repository'
import { IntegrationReauthRequiredException } from '../../common/integration-errors'
import { GoogleAnalyticsOAuthService } from '../connection/oauth'
import {
  listSites,
  queryTopSearches,
  SearchConsoleError,
  type SearchConsoleSite,
  type SearchQueryRow,
} from './search-console.client'
import { hostOf, pickSite } from './site-match'

/**
 * Outcome of a "top searches" request. Anything but `ok` is a state the
 * panel explains (with the fix) instead of an error:
 *   - `no_google`        — no Google Analytics connection for the project
 *   - `needs_permission` — connected before Search Console access was asked for → reconnect
 *   - `needs_reauth`     — Google rejected the stored credentials → reconnect
 *   - `no_site`          — this Google account has no verified Search Console
 *                          property for the project's website
 *   - `api_disabled`     — Search Console API off in Databerry's Google Cloud project
 */
export type TopSearchesStatus =
  | 'ok'
  | 'no_google'
  | 'needs_permission'
  | 'needs_reauth'
  | 'no_site'
  | 'api_disabled'

export interface TopSearchesResponse {
  status: TopSearchesStatus
  connectionId: string | null
  siteUrl: string | null
  /** The project's website host, for "add <host> to Search Console". */
  websiteHost: string | null
  rows: SearchQueryRow[]
}

const SITES_TTL_MS = 10 * 60 * 1000

@Injectable()
export class SearchConsoleService {
  private readonly logger = new Logger(SearchConsoleService.name)
  private readonly sitesCache = new Map<string, { at: number; sites: SearchConsoleSite[] }>()

  constructor(
    private readonly scope: ConnectionScopeService,
    private readonly projects: ProjectsRepository,
    private readonly gaOAuth: GoogleAnalyticsOAuthService,
  ) {}

  async topSearches(
    userId: string,
    projectId: string,
    dateFrom: string,
    dateTo: string,
    limit: number,
  ): Promise<TopSearchesResponse> {
    const { data: project } = await this.projects.findWebsiteUrl(projectId, userId)
    const websiteUrl = (project?.website_url as string | null | undefined) ?? null
    const base = { websiteHost: websiteUrl ? hostOf(websiteUrl) : null, siteUrl: null, rows: [] }

    // The project's own Google connection first, then a Common one.
    const candidates = await this.scope.resolveProjectConnections(userId, projectId, 'list')
    const google =
      candidates.find(c => c.type === 'google_analytics' && c.project_id === projectId) ??
      candidates.find(c => c.type === 'google_analytics')
    if (!google) return { ...base, status: 'no_google', connectionId: null }
    const connectionId = google.id

    let token: string
    try {
      token = await this.gaOAuth.ensureFreshToken(connectionId)
    } catch (err) {
      if (err instanceof IntegrationReauthRequiredException) {
        return { ...base, status: 'needs_reauth', connectionId }
      }
      throw err
    }

    try {
      const sites = await this.sites(connectionId, token)
      const site = pickSite(sites, websiteUrl)
      if (!site) return { ...base, status: 'no_site', connectionId }

      const rows = await queryTopSearches(token, site.siteUrl, dateFrom, dateTo, limit)
      return { ...base, status: 'ok', connectionId, siteUrl: site.siteUrl, rows }
    } catch (err) {
      if (err instanceof SearchConsoleError && err.kind !== 'other') {
        if (err.kind === 'api_disabled') {
          this.logger.error(`Search Console API is disabled for the OAuth client's project: ${err.message}`)
        }
        return {
          ...base,
          status: err.kind === 'missing_scope' ? 'needs_permission' : 'api_disabled',
          connectionId,
        }
      }
      this.logger.warn(`Search Console query failed for ${connectionId}: ${String(err)}`)
      throw err
    }
  }

  private async sites(connectionId: string, token: string): Promise<SearchConsoleSite[]> {
    const hit = this.sitesCache.get(connectionId)
    if (hit && Date.now() - hit.at < SITES_TTL_MS) return hit.sites
    const sites = await listSites(token)
    this.sitesCache.set(connectionId, { at: Date.now(), sites })
    return sites
  }
}
