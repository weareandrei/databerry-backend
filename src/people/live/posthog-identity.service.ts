import { Injectable, Logger, Optional } from '@nestjs/common'
import { DataAccessService } from '../../billing/data-access.service'
import { ConnectionScopeService } from '../../connections/connection-scope'
import { PosthogCredentialsService } from '../../posthog/connection/credentials'
import { PosthogApiClient } from '../../posthog/posthog-api.client'

/** How far back visitors are counted. */
const VISITOR_DAYS = 30

/**
 * Why a project's PostHog gives us no people, for the empty Users page.
 *
 * PostHog's browser SDK only makes a person profile when the site calls
 * `posthog.identify` (its default is `person_profiles: 'identified_only'`).
 * A site that never does has visitors and page views, but no persons for
 * the people sync to import, and syncing again changes nothing.
 */
export interface PeopleSourceCheck {
  /** A PostHog connection answered. False when there is none, or none answered. */
  checked: boolean
  /** Distinct visitors with a page view in the last `days` days, across connections. */
  visitors: number
  /** Person profiles in PostHog, across connections. */
  persons: number
  days: number
}

@Injectable()
export class PosthogIdentityService {
  private readonly logger = new Logger(PosthogIdentityService.name)

  constructor(
    private readonly scope: ConnectionScopeService,
    private readonly credentials: PosthogCredentialsService,
    @Optional() private readonly dataAccess?: DataAccessService,
  ) {}

  async check(userId: string, projectId: string): Promise<PeopleSourceCheck> {
    const result: PeopleSourceCheck = { checked: false, visitors: 0, persons: 0, days: VISITOR_DAYS }
    if (this.dataAccess && !(await this.dataAccess.isActive(userId))) return result

    const connections = await this.scope.resolveProjectConnections(userId, projectId, 'people')
    await Promise.all(
      connections
        .filter(c => c.type === 'posthog')
        .map(async c => {
          try {
            const creds = await this.credentials.getCredentials(c.id)
            if (!creds) return
            const counts = await countVisitorsAndPersons(new PosthogApiClient(creds))
            result.checked = true
            result.visitors += counts.visitors
            result.persons += counts.persons
          } catch (err) {
            // Unknown, not "nobody": the page then keeps its usual wording.
            this.logger.warn(`People source check failed (connection=${c.id}): ${String(err)}`)
          }
        }),
    )
    return result
  }
}

/** Visitors in the last `VISITOR_DAYS` days, and the project's person profiles. */
export async function countVisitorsAndPersons(
  client: PosthogApiClient,
): Promise<{ visitors: number; persons: number }> {
  const [visitors, persons] = await Promise.all([
    client.queryHogql(
      `select uniq(distinct_id) from events where event = '$pageview' and timestamp > now() - interval ${VISITOR_DAYS} day`,
    ),
    client.queryHogql('select count() from persons'),
  ])
  return { visitors: firstNumber(visitors.results), persons: firstNumber(persons.results) }
}

function firstNumber(rows: unknown): number {
  const value = Array.isArray(rows) && Array.isArray(rows[0]) ? rows[0][0] : 0
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}
