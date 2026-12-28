import { Injectable, Logger } from '@nestjs/common'
import { ShortCache } from '../common/short-cache'
import { warnOnce } from '../common/schema-compat'
import { effectivePlanId } from '../connections/plan-limits'
import { ACTIVE, dataAccessFor, type DataAccess } from './data-access'
import { DataAccessRepository } from './data-access.repository'

interface UserEntry {
  access: DataAccess
  /** The plan the user is treated as (free + running trial = starter). */
  planId: string
}

/** Connection types a plan allows; null = all. */
type AllowedTypes = string[] | null

/** Checked on most requests; a plan change shows within this (or at once on this instance — see `invalidate`). */
const CACHE_MS = 60_000

/**
 * The paid-only rule (`data-access.ts`) for a user, a connection or a
 * Stripe account, cached briefly per user.
 *
 * Fails OPEN: when the account can't be read (database hiccup) the user is
 * treated as active and a warning is logged — a paying customer must never
 * lose data because of our own outage.
 */
@Injectable()
export class DataAccessService {
  private readonly logger = new Logger(DataAccessService.name)
  private readonly cache = new ShortCache<UserEntry>(CACHE_MS, 5000)
  private readonly plans = new ShortCache<AllowedTypes>(5 * 60_000, 100)

  constructor(private readonly repo: DataAccessRepository) {}

  async forUser(userId: string): Promise<DataAccess> {
    return (await this.entry(userId))?.access ?? ACTIVE
  }

  /**
   * Whether the user's connections of `type` may be used right now: data
   * active AND the plan includes the type (Starter has no `mcp` or
   * `webhook`). Existing connections of an excluded type are kept but not
   * called / not recorded. Fails open like the rest.
   */
  async canUseConnectionType(userId: string, type: string): Promise<boolean> {
    const entry = await this.entry(userId)
    if (!entry) return true
    if (!entry.access.active) return false
    const allowed = await this.allowedTypes(entry.planId)
    return allowed === null || allowed.includes(type)
  }

  /** Null when the account couldn't be read (callers fail open). */
  private async entry(userId: string): Promise<UserEntry | null> {
    try {
      return await this.cache.get(userId, () => this.load(userId))
    } catch (err) {
      this.logger.warn(`data access for ${userId} unknown — treating as active: ${String(err)}`)
      return null
    }
  }

  private async allowedTypes(planId: string): Promise<AllowedTypes> {
    try {
      return await this.plans.get(planId, async () => {
        const { data, error } = await this.repo.findPlanTypes(planId)
        if (error) throw new Error(error.message)
        // No row, or a custom (contact-sales) plan: no restriction.
        if (!data || data.is_custom_plan === true) return null
        return Array.isArray(data.allowed_connection_types) ? data.allowed_connection_types : null
      })
    } catch (err) {
      this.logger.warn(`plan ${planId} unknown — allowing every connection type: ${String(err)}`)
      return null
    }
  }

  async isActive(userId: string): Promise<boolean> {
    return (await this.forUser(userId)).active
  }

  /** After a plan change, so this instance stops serving the old answer. */
  invalidate(userId: string): void {
    this.cache.delete(userId)
  }

  /**
   * Which of `userIds` are active — one read for a whole cron run. On a
   * read failure everyone counts as active (fail open).
   */
  async activeUsers(userIds: Iterable<string>): Promise<Set<string>> {
    const ids = [...new Set(userIds)].filter(Boolean)
    if (ids.length === 0) return new Set()
    const { data, error } = await this.repo.findAccounts(ids)
    if (error) {
      this.logger.warn(`data access lookup failed — treating ${ids.length} user(s) as active: ${error.message}`)
      return new Set(ids)
    }
    const byUser = new Map(data.map(row => [row.user_id, row]))
    const now = Date.now()
    return new Set(ids.filter(id => dataAccessFor(byUser.get(id) ?? null, now).active))
  }

  /** Whether the owner of a connection is active (true when the connection is gone — callers handle that). */
  async isConnectionActive(connectionId: string): Promise<boolean> {
    const { data, error } = await this.repo.findConnectionOwner(connectionId)
    if (error) {
      this.logger.warn(`owner of connection ${connectionId} unknown — treating as active: ${error.message}`)
      return true
    }
    const userId = (data as { user_id?: string } | null)?.user_id
    return userId ? this.isActive(userId) : true
  }

  /**
   * A Stripe account (data source) keeps syncing while ANY user connected
   * to it is active. No connection left → true (the sync's own
   * "no credentials" check handles that).
   */
  async isStripeAccountActive(stripeAccountId: string): Promise<boolean> {
    const { data: owners, error } = await this.repo.findStripeAccountOwners(stripeAccountId)
    if (error) {
      this.logger.warn(`owners of Stripe account ${stripeAccountId} unknown — treating as active: ${error.message}`)
      return true
    }
    if (owners.length === 0) return true
    return (await this.activeUsers(owners)).size > 0
  }

  private async load(userId: string): Promise<UserEntry> {
    const { data, error, hasEndedColumn } = await this.repo.findAccount(userId)
    if (error) throw new Error(error.message)
    if (!hasEndedColumn) {
      warnOnce(
        this.logger,
        'accounts.subscription_ended_at',
        'accounts.subscription_ended_at is missing — ended subscriptions read as "trial ended" / ' +
          '"never subscribed". Apply scripts/2026-12-paid-only.sql.',
      )
    }
    return { access: dataAccessFor(data), planId: effectivePlanId(data?.plan_id, data?.trial_ends_at) }
  }
}
