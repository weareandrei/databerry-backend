import { Injectable, Logger, NotFoundException, Optional } from '@nestjs/common'
import { DataAccessService } from '../billing/data-access.service'
import { decryptForUser, isEncrypted } from '../common/crypto/encryption'
import { classifyConnectionError, describeConnectionError } from '../connections/connection-health'
import { ConnectionScopeService, type ScopedConnection } from '../connections/connection-scope'
import { ConnectionsRepository } from '../connections/connections.repository'
import { GoogleAnalyticsOAuthService } from '../google-analytics/connection/oauth'
import { GoogleAnalyticsRepository } from '../google-analytics/connection/google-analytics.repository'
import { GoogleAnalyticsDataClient } from '../google-analytics/google-analytics-data.client'
import { SearchConsoleService } from '../google-analytics/search-console/search-console.service'
import { countVisitorsAndPersons } from '../people/live/posthog-identity.service'
import { fetchRecentRecordings } from '../people/live/posthog-recordings'
import { PosthogCredentialsService } from '../posthog/connection/credentials'
import {
  PosthogApiClient,
  PosthogApiError,
  describePosthogError,
} from '../posthog/posthog-api.client'
import { ProjectsRepository } from '../projects/projects.repository'
import { StripeApiClient, StripePermissionError } from '../stripe/stripe-api.client'
import { PolarRevenueService } from '../polar-revenue/polar-revenue.service'
import { SupabaseService } from '../supabase/supabase.service'

/**
 * Everything that keeps a project's numbers from being whole, checked
 * live: each tool is asked directly, not only what we last stored.
 *
 * A check that can't run (a timeout, an outage) says so as a warning
 * rather than passing: "we couldn't tell" isn't "all good".
 */

export type HealthStatus = 'ok' | 'warning' | 'problem'

/** What the dashboard offers to fix it. */
export type HealthFix =
  | { kind: 'connections'; label: string }
  | { kind: 'project_settings'; label: string }
  | { kind: 'link'; label: string; href: string }

export interface HealthCheck {
  /** Stable across runs, for the list's keys. */
  id: string
  status: HealthStatus
  /** The tool it's about, for its logo; null for the project itself. */
  tool: string | null
  /** The connection's name when the project has several of one tool. */
  connectionName: string | null
  title: string
  detail: string
  fix: HealthFix | null
}

export interface ProjectHealth {
  checks: HealthCheck[]
  checkedAt: string
}

interface ConnectionRow {
  id: string
  name: string | null
  type: string
  project_id: string | null
  status: string | null
  last_error: string | null
}

/** Per live call; a check slower than this reports "couldn't check". */
const CHECK_TIMEOUT_MS = 20_000
const VISITOR_DAYS = 30

const POSTHOG_IDENTIFY_DOCS = 'https://posthog.com/docs/product-analytics/identify'
const POSTHOG_REPLAY_SETTINGS = 'https://us.posthog.com/settings/project-replay'
const POSTHOG_INSTALL_DOCS = 'https://posthog.com/docs/libraries/js'

const TOOL_LABEL: Record<string, string> = {
  stripe: 'Stripe',
  stripe_manual: 'Stripe',
  polar: 'Polar',
  posthog: 'PostHog',
  google_analytics: 'Google Analytics',
  sentry: 'Sentry',
  calendly: 'Calendly',
  vercel: 'Vercel',
  webhook: 'Webhook',
  mcp: 'MCP',
  custom: 'Custom source',
}

const OPEN_CONNECTIONS: HealthFix = { kind: 'connections', label: 'Open connections' }

@Injectable()
export class ProjectHealthService {
  private readonly logger = new Logger(ProjectHealthService.name)

  constructor(
    private readonly supabase: SupabaseService,
    private readonly scope: ConnectionScopeService,
    private readonly connections: ConnectionsRepository,
    private readonly projects: ProjectsRepository,
    private readonly posthogCredentials: PosthogCredentialsService,
    private readonly gaOAuth: GoogleAnalyticsOAuthService,
    private readonly gaRepository: GoogleAnalyticsRepository,
    private readonly searchConsole: SearchConsoleService,
    @Optional() private readonly dataAccess?: DataAccessService,
    @Optional() private readonly polar?: PolarRevenueService,
  ) {}

  async check(userId: string, projectId: string): Promise<ProjectHealth> {
    const { data: project } = await this.projects.findWebsiteUrl(projectId, userId)
    if (!project) throw new NotFoundException('Project not found')
    const checkedAt = new Date().toISOString()

    // Paused data: every tool call answers 402, so the pause is the one problem.
    if (this.dataAccess && !(await this.dataAccess.isActive(userId))) {
      return {
        checkedAt,
        checks: [
          {
            id: 'data-paused',
            status: 'problem',
            tool: null,
            connectionName: null,
            title: 'Your data is paused',
            detail:
              'Nothing is read from your tools until you pick a plan, so these checks can’t run.',
            fix: null,
          },
        ],
      }
    }

    const [listed, traffic, people] = await Promise.all([
      this.scope.resolveProjectConnections(userId, projectId, 'list'),
      this.scope.resolveProjectConnections(userId, projectId, 'traffic'),
      this.scope.resolveProjectConnections(userId, projectId, 'people'),
    ])
    const rows = await this.connectionRows(userId, listed)
    const named = (type: string) => rows.filter(r => sameTool(r.type, type)).length > 1
    const nameOf = (r: ConnectionRow) => (named(r.type) ? (r.name ?? null) : null)
    const websiteUrl = (project.website_url as string | null | undefined) ?? null

    const checks: HealthCheck[] = [...this.projectChecks(rows, traffic, people, websiteUrl)]

    const live = await Promise.all(
      rows.map(row => {
        switch (row.type) {
          case 'stripe':
          case 'stripe_manual':
            return this.stripeChecks(userId, row, nameOf(row))
          case 'polar':
            return this.polarChecks(row, nameOf(row))
          case 'posthog':
            return this.posthogChecks(
              row,
              nameOf(row),
              people.some(p => p.id === row.id),
            )
          case 'google_analytics':
            return this.gaChecks(row, nameOf(row))
          default:
            return Promise.resolve(storedStatusChecks(row, nameOf(row)))
        }
      }),
    )
    checks.push(...live.flat())

    if (rows.some(r => r.type === 'google_analytics')) {
      checks.push(await this.searchConsoleCheck(userId, projectId, websiteUrl))
    }

    checks.push(...(await this.peopleSyncChecks(people, rows)))
    return { checkedAt, checks: sortChecks(checks) }
  }

  // ── Project ──────────────────────────────────────────────────────────

  private projectChecks(
    rows: ConnectionRow[],
    traffic: ScopedConnection[],
    people: ScopedConnection[],
    websiteUrl: string | null,
  ): HealthCheck[] {
    const out: HealthCheck[] = []
    out.push(
      traffic.length > 0
        ? ok(
            'traffic-source',
            null,
            'Visitors are counted',
            `From ${TOOL_LABEL[traffic[0]!.type] ?? traffic[0]!.type}.`,
          )
        : {
            id: 'traffic-source',
            status: 'problem',
            tool: null,
            connectionName: null,
            title: 'Nothing counts this project’s visitors',
            detail:
              'Link Google Analytics or PostHog to this project to see page views, sources and countries.',
            fix: OPEN_CONNECTIONS,
          },
    )
    const hasRevenue = rows.some(r => ['stripe', 'stripe_manual', 'polar'].includes(r.type))
    if (!hasRevenue) {
      out.push({
        id: 'revenue-source',
        status: 'warning',
        tool: null,
        connectionName: null,
        title: 'No revenue source',
        detail: 'Connect Stripe or Polar to see revenue next to your traffic, and who paid.',
        fix: OPEN_CONNECTIONS,
      })
    }
    if (people.length === 0) {
      out.push({
        id: 'people-source',
        status: 'warning',
        tool: null,
        connectionName: null,
        title: 'No source for your users',
        detail:
          'The Users page fills from Stripe or PostHog connected to this project (shared connections don’t count here).',
        fix: OPEN_CONNECTIONS,
      })
    }
    if (!websiteUrl) {
      out.push({
        id: 'website-url',
        status: 'warning',
        tool: null,
        connectionName: null,
        title: 'No website address',
        detail: 'Add the project’s website so we can find it in Google Search Console.',
        fix: { kind: 'project_settings', label: 'Project settings' },
      })
    }
    return out
  }

  // ── Polar ────────────────────────────────────────────────────────────

  private async polarChecks(row: ConnectionRow, name: string | null): Promise<HealthCheck[]> {
    const id = `polar:${row.id}`
    if (!this.polar) return storedStatusChecks(row, name)
    try {
      const found = await withTimeout(this.polar.check(row.id), 'Polar')
      if (found === 'missing')
        return [
          problem(id, 'polar', 'Polar needs connecting again', 'Its token is missing. Add Polar again.', name),
        ]
      return [ok(id, 'polar', 'Polar can be reached', 'Your token reads orders.', name)]
    } catch (err) {
      if (err instanceof TimeoutError) return [couldNotCheck(id, 'polar', 'Polar', name)]
      const status = (err as { status?: number }).status
      if (status === 401 || status === 403)
        return [
          problem(
            id,
            'polar',
            'Polar token is missing a permission',
            'Create an organization access token with read access to orders, subscriptions and organizations, and add Polar again.',
            name,
          ),
        ]
      return [couldNotCheck(id, 'polar', 'Polar', name)]
    }
  }

  // ── Stripe ───────────────────────────────────────────────────────────

  private async stripeChecks(
    userId: string,
    row: ConnectionRow,
    name: string | null,
  ): Promise<HealthCheck[]> {
    const id = `stripe:${row.id}`
    try {
      const client = await this.stripeClient(userId, row)
      // The same read the revenue chart makes.
      await withTimeout(client.get('charges', { limit: '1' }), 'Stripe')
      return [ok(id, 'stripe', 'Stripe can be reached', 'Your key reads charges.', name)]
    } catch (err) {
      if (err instanceof StripePermissionError) {
        return [
          problem(
            id,
            'stripe',
            'Stripe key is missing a permission',
            `${err.message} Create a restricted key with read access to charges, customers and subscriptions.`,
            name,
          ),
        ]
      }
      if (err instanceof TimeoutError) return [couldNotCheck(id, 'stripe', 'Stripe', name)]
      if (err instanceof MissingStripeKeyError)
        return [problem(id, 'stripe', 'Stripe key is missing', err.message, name)]
      const kind = classifyConnectionError(err)
      return [
        problem(
          id,
          'stripe',
          kind === 'needs_reauth' ? 'Stripe rejected the key' : 'Stripe can’t be reached',
          kind === 'needs_reauth'
            ? 'The key was revoked or rolled. Reconnect Stripe with a current key.'
            : describeConnectionError(err, kind),
          name,
        ),
      ]
    }
  }

  private async stripeClient(userId: string, row: ConnectionRow): Promise<StripeApiClient> {
    const secret =
      row.type === 'stripe_manual'
        ? ((await this.connections.getManualApiKey(row.id)).data?.api_key as string | undefined)
        : ((await this.connections.getConnectAccessToken(row.id)).data?.access_token as
            | string
            | undefined)
    if (!secret)
      throw new MissingStripeKeyError('Stripe credentials are missing. Reconnect Stripe.')
    return new StripeApiClient(isEncrypted(secret) ? decryptForUser(secret, userId) : secret)
  }

  // ── PostHog ──────────────────────────────────────────────────────────

  private async posthogChecks(
    row: ConnectionRow,
    name: string | null,
    inPeople: boolean,
  ): Promise<HealthCheck[]> {
    const base = `posthog:${row.id}`
    const creds = await this.posthogCredentials.getCredentials(row.id).catch(() => null)
    if (!creds) {
      return [
        problem(
          `${base}:reach`,
          'posthog',
          'PostHog key is missing',
          'Reconnect PostHog with a personal API key.',
          name,
        ),
      ]
    }
    const client = new PosthogApiClient(creds)

    let project: { session_recording_opt_in?: unknown }
    try {
      project = await withTimeout(
        client.getJson<{ session_recording_opt_in?: unknown }>('/'),
        'PostHog',
      )
    } catch (err) {
      if (err instanceof TimeoutError)
        return [couldNotCheck(`${base}:reach`, 'posthog', 'PostHog', name)]
      const { reason, message } = describePosthogError(err)
      return [
        problem(
          `${base}:reach`,
          'posthog',
          reason === 'invalid_key' ? 'PostHog rejected the key' : 'PostHog can’t be reached',
          message,
          name,
        ),
      ]
    }

    const out: HealthCheck[] = [
      ok(`${base}:reach`, 'posthog', 'PostHog can be reached', 'Your key reads the project.', name),
    ]

    const [counts, recordings] = await Promise.all([
      withTimeout(countVisitorsAndPersons(client), 'PostHog').then(
        v => ({ ok: true as const, ...v }),
        (err: unknown) => ({ ok: false as const, err }),
      ),
      withTimeout(fetchRecentRecordings(client, row.id, 1), 'PostHog').then(
        () => ({ ok: true as const }),
        (err: unknown) => ({ ok: false as const, err }),
      ),
    ])

    // Page views: is the snippet on the site at all?
    if (!counts.ok) {
      out.push(couldNotCheck(`${base}:pageviews`, 'posthog', 'PostHog visitors', name))
    } else if (counts.visitors === 0) {
      out.push({
        id: `${base}:pageviews`,
        status: 'problem',
        tool: 'posthog',
        connectionName: name,
        title: 'PostHog saw no page views',
        detail: `Nothing in the last ${VISITOR_DAYS} days. Check that PostHog’s snippet is on your site and uses this project’s key.`,
        fix: { kind: 'link', label: 'Install guide', href: POSTHOG_INSTALL_DOCS },
      })
    } else {
      out.push(
        ok(
          `${base}:pageviews`,
          'posthog',
          'PostHog records page views',
          `${counts.visitors.toLocaleString('en')} visitors in the last ${VISITOR_DAYS} days.`,
          name,
        ),
      )
    }

    // Identify: without it there are no people to import.
    if (inPeople && counts.ok) {
      out.push(
        counts.persons > 0
          ? ok(
              `${base}:identify`,
              'posthog',
              'PostHog identifies users',
              `${counts.persons.toLocaleString('en')} people known by name or id.`,
              name,
            )
          : {
              id: `${base}:identify`,
              status: 'problem',
              tool: 'posthog',
              connectionName: name,
              title: 'PostHog doesn’t identify users',
              detail:
                (counts.visitors > 0
                  ? `All ${counts.visitors.toLocaleString('en')} visitors are anonymous, so the Users page stays empty. `
                  : 'PostHog knows nobody by name, so the Users page stays empty. ') +
                'Call posthog.identify() when someone signs in.',
              fix: { kind: 'link', label: 'How to identify users', href: POSTHOG_IDENTIFY_DOCS },
            },
      )
    }

    // Session recordings: turned on, and readable with this key.
    if (project.session_recording_opt_in === false) {
      out.push({
        id: `${base}:recordings`,
        status: 'warning',
        tool: 'posthog',
        connectionName: name,
        title: 'Session recording is off',
        detail: 'Turn on “Record user sessions” in PostHog to watch your users’ visits here.',
        fix: { kind: 'link', label: 'PostHog replay settings', href: POSTHOG_REPLAY_SETTINGS },
      })
    } else if (
      !recordings.ok &&
      recordings.err instanceof PosthogApiError &&
      recordings.err.reason === 'missing_permission'
    ) {
      out.push({
        id: `${base}:recordings`,
        status: 'warning',
        tool: 'posthog',
        connectionName: name,
        title: 'Key can’t read session recordings',
        detail:
          'Add “Session recording: read” to your PostHog personal API key, or make a new key with it.',
        fix: OPEN_CONNECTIONS,
      })
    } else if (!recordings.ok) {
      out.push(couldNotCheck(`${base}:recordings`, 'posthog', 'session recordings', name))
    } else if (project.session_recording_opt_in === true) {
      out.push(
        ok(
          `${base}:recordings`,
          'posthog',
          'Session recordings are on',
          'Recorded visits play in each user’s panel.',
          name,
        ),
      )
    }
    return out
  }

  // ── Google Analytics ─────────────────────────────────────────────────

  private async gaChecks(row: ConnectionRow, name: string | null): Promise<HealthCheck[]> {
    const id = `google_analytics:${row.id}`
    const { data } = await this.gaRepository.findPropertyId(row.id)
    const propertyId = (data?.property_id as string | undefined) ?? null
    if (!propertyId) {
      return [
        problem(
          id,
          'google_analytics',
          'No Google Analytics property chosen',
          'Pick which GA4 property this connection reads.',
          name,
        ),
      ]
    }
    try {
      const token = await withTimeout(this.gaOAuth.ensureFreshToken(row.id), 'Google')
      const report = await withTimeout(
        new GoogleAnalyticsDataClient(token, row.id).runReport(propertyId, {
          dateRanges: [{ startDate: `${VISITOR_DAYS}daysAgo`, endDate: 'today' }],
          metrics: [{ name: 'activeUsers' }],
        }),
        'Google Analytics',
      )
      const users = Number(report.rows?.[0]?.metricValues?.[0]?.value ?? 0)
      if (!users) {
        return [
          {
            id,
            status: 'problem',
            tool: 'google_analytics',
            connectionName: name,
            title: 'Google Analytics saw no visitors',
            detail: `Nothing in the last ${VISITOR_DAYS} days. Check that the GA tag is on your site and the right property is chosen.`,
            fix: OPEN_CONNECTIONS,
          },
        ]
      }
      return [
        ok(
          id,
          'google_analytics',
          'Google Analytics can be reached',
          `${users.toLocaleString('en')} visitors in the last ${VISITOR_DAYS} days.`,
          name,
        ),
      ]
    } catch (err) {
      if (err instanceof TimeoutError)
        return [couldNotCheck(id, 'google_analytics', 'Google Analytics', name)]
      const kind = classifyConnectionError(err)
      return [
        problem(
          id,
          'google_analytics',
          kind === 'needs_reauth'
            ? 'Google sign-in expired'
            : kind === 'needs_setup'
              ? 'Google Analytics property unavailable'
              : 'Google Analytics can’t be reached',
          kind === 'needs_reauth'
            ? 'Reconnect Google Analytics to keep reading it.'
            : describeConnectionError(err, kind),
          name,
        ),
      ]
    }
  }

  // ── Search Console ───────────────────────────────────────────────────

  private async searchConsoleCheck(
    userId: string,
    projectId: string,
    websiteUrl: string | null,
  ): Promise<HealthCheck> {
    const id = 'search_console'
    const to = new Date()
    const from = new Date(to.getTime() - 28 * 86_400_000)
    const day = (d: Date) => d.toISOString().slice(0, 10)
    try {
      const res = await withTimeout(
        this.searchConsole.topSearches(userId, projectId, day(from), day(to), 1),
        'Search Console',
      )
      switch (res.status) {
        case 'ok':
          return ok(
            id,
            'search_console',
            'Search queries are visible',
            `From ${res.siteUrl ?? 'Search Console'}.`,
          )
        case 'needs_permission':
          return {
            ...problem(
              id,
              'search_console',
              'Search queries aren’t visible',
              'Google was connected before Search Console access was asked for. Reconnect Google Analytics and allow Search Console.',
            ),
            status: 'warning',
          }
        case 'needs_reauth':
          return problem(
            id,
            'search_console',
            'Google sign-in expired',
            'Reconnect Google Analytics to see search queries.',
          )
        case 'no_site':
          return {
            id,
            status: 'warning',
            tool: 'search_console',
            connectionName: null,
            title: 'Search queries aren’t visible',
            detail: websiteUrl
              ? `This Google account has no Search Console property for ${res.websiteHost ?? websiteUrl}. Add and verify it in Search Console.`
              : 'Add the project’s website address so we can match it in Search Console.',
            fix: websiteUrl
              ? {
                  kind: 'link',
                  label: 'Open Search Console',
                  href: 'https://search.google.com/search-console',
                }
              : { kind: 'project_settings', label: 'Project settings' },
          }
        case 'api_disabled':
          return couldNotCheck(id, 'search_console', 'Search Console')
        case 'no_google':
          return {
            id,
            status: 'warning',
            tool: 'search_console',
            connectionName: null,
            title: 'Search queries aren’t visible',
            detail: 'Search queries come through Google Analytics. Connect it to this project.',
            fix: OPEN_CONNECTIONS,
          }
      }
    } catch (err) {
      this.logger.warn(`Search Console check failed for project ${projectId}: ${String(err)}`)
      return couldNotCheck(id, 'search_console', 'Search Console')
    }
  }

  // ── People sync ──────────────────────────────────────────────────────

  private async peopleSyncChecks(
    people: ScopedConnection[],
    rows: ConnectionRow[],
  ): Promise<HealthCheck[]> {
    if (people.length === 0) return []
    const { data, error } = await this.supabase
      .getClient()
      .from('connection_sync_state')
      .select('connection_id, last_status, last_error')
      .in(
        'connection_id',
        people.map(p => p.id),
      )
    if (error) return []
    const out: HealthCheck[] = []
    for (const state of (data ?? []) as {
      connection_id: string
      last_status: string | null
      last_error: string | null
    }[]) {
      if (!state.last_error) continue
      const row = rows.find(r => r.id === state.connection_id)
      const tool = row ? toolOf(row.type) : null
      out.push({
        id: `sync:${state.connection_id}`,
        status: 'problem',
        tool,
        connectionName: row?.name ?? null,
        title: `Users couldn’t be imported from ${row ? (TOOL_LABEL[row.type] ?? row.type) : 'a connection'}`,
        detail: state.last_error.slice(0, 300),
        fix: OPEN_CONNECTIONS,
      })
    }
    return out
  }

  private async connectionRows(
    userId: string,
    listed: ScopedConnection[],
  ): Promise<ConnectionRow[]> {
    if (listed.length === 0) return []
    const { data, error } = await this.supabase
      .getClient()
      .from('connections')
      .select('id, name, type, project_id, status, last_error')
      .eq('user_id', userId)
      .in(
        'id',
        listed.map(c => c.id),
      )
    if (error) throw new Error(error.message)
    return (data ?? []) as ConnectionRow[]
  }
}

// ── Helpers ────────────────────────────────────────────────────────────

class TimeoutError extends Error {}
class MissingStripeKeyError extends Error {}

function withTimeout<T>(work: Promise<T>, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new TimeoutError(`${what} took too long`)), CHECK_TIMEOUT_MS)
    }),
  ]).finally(() => clearTimeout(timer))
}

function toolOf(type: string): string {
  return type === 'stripe_manual' ? 'stripe' : type
}

function sameTool(a: string, b: string): boolean {
  return toolOf(a) === toolOf(b)
}

function ok(
  id: string,
  tool: string | null,
  title: string,
  detail: string,
  connectionName: string | null = null,
): HealthCheck {
  return { id, status: 'ok', tool, connectionName, title, detail, fix: null }
}

function problem(
  id: string,
  tool: string,
  title: string,
  detail: string,
  connectionName: string | null = null,
): HealthCheck {
  return { id, status: 'problem', tool, connectionName, title, detail, fix: OPEN_CONNECTIONS }
}

function couldNotCheck(
  id: string,
  tool: string,
  what: string,
  connectionName: string | null = null,
): HealthCheck {
  return {
    id,
    status: 'warning',
    tool,
    connectionName,
    title: `Couldn’t check ${what}`,
    detail: 'It didn’t answer in time or had a hiccup. Try again in a minute.',
    fix: null,
  }
}

/** Connections we don't ask live (Sentry, Calendly, …): their last stored result. */
function storedStatusChecks(row: ConnectionRow, name: string | null): HealthCheck[] {
  const label = TOOL_LABEL[row.type] ?? row.type
  if (!row.status) return []
  if (row.status === 'ok')
    return [
      ok(
        `${row.type}:${row.id}`,
        row.type,
        `${label} is working`,
        'Its last request worked.',
        name,
      ),
    ]
  return [
    problem(
      `${row.type}:${row.id}`,
      row.type,
      row.status === 'needs_reauth' ? `${label} needs reconnecting` : `${label} has a problem`,
      row.last_error ?? 'Its last request failed.',
      name,
    ),
  ]
}

const ORDER: Record<HealthStatus, number> = { problem: 0, warning: 1, ok: 2 }

function sortChecks(checks: HealthCheck[]): HealthCheck[] {
  return checks
    .map((c, i) => ({ c, i }))
    .sort((a, b) => ORDER[a.c.status] - ORDER[b.c.status] || a.i - b.i)
    .map(({ c }) => c)
}
