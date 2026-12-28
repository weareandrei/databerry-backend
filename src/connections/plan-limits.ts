import {
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common'
import { ConnectionsRepository } from './connections.repository'

/**
 * Server-side plan limits (the `subscriptions` row of the user's plan).
 * The web app checks the same numbers before opening a "create" dialog
 * (`usePlanLimits`), but only these checks hold against a direct API call.
 *
 * Refusals are a 403 with a stable `error` code the app can branch on:
 *   PLAN_EXCLUDES_TYPE — the plan doesn't include this integration (upgrade)
 *   PLAN_LIMIT_REACHED — the plan's count is used up (remove one, or upgrade)
 */
export type PlanLimitCode = 'PLAN_EXCLUDES_TYPE' | 'PLAN_LIMIT_REACHED'

export interface PlanLimitPayload {
  statusCode: 403
  error: PlanLimitCode
  message: string
  /** What hit the limit: 'project', 'view', or the connection type. */
  resource: string
  planId: string
  limit: number | null
}

/** Free account inside its trial counts as Starter, like `AccountsService`. */
export function effectivePlanId(
  planId: string | null | undefined,
  trialEndsAt: string | null | undefined,
  now: number = Date.now(),
): string {
  const plan = planId ?? 'free'
  if (plan === 'free' && trialEndsAt && Date.parse(trialEndsAt) > now) return 'starter'
  return plan
}

/** Both Stripe variants share one per-type allowance (same rule as the app). */
export function connectionBucket(type: string): string[] {
  return type === 'stripe' || type === 'stripe_manual' ? ['stripe', 'stripe_manual'] : [type]
}

/** No plan row to go by: hold everyone to the Pro number. */
const DEFAULT_CONNECTIONS_PER_TYPE = 10

interface PlanRow {
  name?: string | null
  max_projects?: number | null
  /** null = unlimited (Pro). */
  max_views_per_project?: number | null
  max_connections_per_type?: number | null
  allowed_connection_types?: string[] | null
  is_custom_plan?: boolean | null
}

function refuse(payload: Omit<PlanLimitPayload, 'statusCode'>): never {
  throw new ForbiddenException({ statusCode: 403, ...payload } satisfies PlanLimitPayload)
}

@Injectable()
export class PlanLimitsService {
  private readonly logger = new Logger(PlanLimitsService.name)

  constructor(private readonly connectionsRepository: ConnectionsRepository) {}

  /** Before creating a connection of `type` (API key, webhook, or the start of an OAuth flow). */
  async assertCanAddConnection(userId: string, type: string): Promise<void> {
    const { planId, plan } = await this.loadPlan(userId)
    if (plan?.is_custom_plan === true) return

    const planName = plan?.name ?? 'current'
    const isWebhook = type === 'webhook'
    const allowed = plan?.allowed_connection_types
    if (Array.isArray(allowed) && !allowed.includes(type)) {
      refuse({
        error: 'PLAN_EXCLUDES_TYPE',
        message: isWebhook
          ? `Your ${planName} plan doesn't include webhooks. Upgrade to add one.`
          : `Your ${planName} plan doesn't include this integration. Upgrade to add it.`,
        resource: type,
        planId,
        limit: null,
      })
    }

    const cap = plan?.max_connections_per_type ?? DEFAULT_CONNECTIONS_PER_TYPE
    const { count, error } = await this.connectionsRepository.countByTypes(
      userId,
      connectionBucket(type),
    )
    if (error) {
      this.logger.warn(`assertCanAddConnection: count failed (user=${userId}): ${error.message}`)
      throw new InternalServerErrorException("Couldn't check your plan's limits. Please try again.")
    }
    if ((count ?? 0) >= cap) {
      const noun = isWebhook ? 'webhook' : 'connection'
      refuse({
        error: 'PLAN_LIMIT_REACHED',
        message: isWebhook
          ? `Your ${planName} plan allows up to ${cap} ${noun}${cap === 1 ? '' : 's'}. Remove one to add another.`
          : `Your ${planName} plan allows up to ${cap} ${noun}${cap === 1 ? '' : 's'} of this type. Remove one or upgrade to add another.`,
        resource: type,
        planId,
        limit: cap,
      })
    }
  }

  /** Before creating a project. */
  async assertCanAddProject(userId: string): Promise<void> {
    const { planId, plan } = await this.loadPlan(userId)
    // No plan row (or a custom plan): nothing to hold the user to.
    if (!plan || plan.is_custom_plan === true || plan.max_projects == null) return

    const cap = plan.max_projects
    const { count, error } = await this.connectionsRepository.countProjects(userId)
    if (error) {
      this.logger.warn(`assertCanAddProject: count failed (user=${userId}): ${error.message}`)
      throw new InternalServerErrorException("Couldn't check your plan's limits. Please try again.")
    }
    if ((count ?? 0) >= cap) {
      refuse({
        error: 'PLAN_LIMIT_REACHED',
        message: `Your ${plan.name ?? 'current'} plan allows up to ${cap} project${cap === 1 ? '' : 's'}. Remove one or upgrade to add another.`,
        resource: 'project',
        planId,
        limit: cap,
      })
    }
  }

  /**
   * Before creating a view in `projectId`. `max_views_per_project` null
   * (Pro) = unlimited; Starter allows 20 per project.
   */
  async assertCanAddView(userId: string, projectId: string): Promise<void> {
    const { planId, plan } = await this.loadPlan(userId)
    if (!plan || plan.is_custom_plan === true || plan.max_views_per_project == null) return

    const cap = plan.max_views_per_project
    const { count, error } = await this.connectionsRepository.countViewsInProject(userId, projectId)
    if (error) {
      this.logger.warn(`assertCanAddView: count failed (user=${userId}): ${error.message}`)
      throw new InternalServerErrorException("Couldn't check your plan's limits. Please try again.")
    }
    if ((count ?? 0) >= cap) {
      refuse({
        error: 'PLAN_LIMIT_REACHED',
        message: `Your ${plan.name ?? 'current'} plan allows up to ${cap} view${cap === 1 ? '' : 's'} per project. Remove one or upgrade to add another.`,
        resource: 'view',
        planId,
        limit: cap,
      })
    }
  }

  private async loadPlan(userId: string): Promise<{ planId: string; plan: PlanRow | null }> {
    const { data: account } = await this.connectionsRepository.findAccountPlan(userId)
    const planId = effectivePlanId(
      account?.plan_id as string | null | undefined,
      account?.trial_ends_at as string | null | undefined,
    )
    const { data: plan, error } = await this.connectionsRepository.findPlanLimits(planId)
    if (error) this.logger.warn(`plan lookup failed (plan=${planId}): ${error.message}`)
    return { planId, plan: (plan as PlanRow | null) ?? null }
  }
}
