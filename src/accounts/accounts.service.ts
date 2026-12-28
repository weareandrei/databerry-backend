import { Injectable } from '@nestjs/common'
import { AccountsRepository } from './accounts.repository'
import { dataAccessFor, isTrialEligible, type DataAccess } from '../billing/data-access'

export interface Account {
  id: string
  userId: string
  planId: string
  /**
   * The plan the user should be TREATED as right now:
   *   - paid `plan_id` → itself (paying always wins, no trial logic)
   *   - 'free' + active trial (`trial_ends_at` in the future) → 'starter'
   *   - 'free' + no/expired trial → 'free'
   * Frontend consumers (limits, sidebar badge, tier picker) read THIS,
   * not `planId` — so a trialing user gets the full Starter feature
   * set without us touching `plan_id` (which still records what they
   * actually pay for, i.e. nothing).
   */
  effectivePlanId: string
  /**
   * Whether the user has finished (or explicitly skipped) the
   * /onboarding flow. FALSE on fresh accounts → the hub layout
   * redirects them into onboarding until this flips. Set via
   * `markOnboardingComplete`; never unset. Skipping counts as
   * complete — we never re-nag; the skip/finish distinction lives
   * only in PostHog events fired client-side.
   */
  onboardingComplete: boolean
  /**
   * The account's trial, if it ever had one: the Starter Stripe trial
   * (written by the billing webhook from the subscription) or an old
   * card-less trial. NULL = never trialled.
   */
  trialStartedAt: string | null
  trialEndsAt: string | null
  /**
   * Whether Databerry is pulling new data for this account (paid plan or
   * running trial), and if not, why and since when. See
   * `billing/data-access.ts`.
   */
  dataAccess: DataAccess
  /** True when checkout would give the 7-day Starter trial (never trialled or subscribed). */
  trialEligible: boolean
  createdAt: string
  updatedAt: string
}

@Injectable()
export class AccountsService {
  constructor(private readonly accountsRepository: AccountsRepository) {}

  async getOrCreateAccount(userId: string): Promise<Account> {
    const { data, error } = await this.accountsRepository.upsertByUserId(userId)
    if (error) throw new Error(error.message)
    return this.toCamel(data)
  }

  /**
   * Flip `onboarding_complete` to TRUE for the user's account row.
   * Idempotent — re-marking an already-complete account is a no-op
   * update. Routes through `getOrCreateAccount` first so a missing
   * row (pre-trigger user) is healed rather than silently updating
   * zero rows.
   */
  async markOnboardingComplete(userId: string): Promise<Account> {
    await this.getOrCreateAccount(userId)

    const { data, error } = await this.accountsRepository.markOnboardingComplete(userId)
    if (error) throw new Error(error.message)
    return this.toCamel(data)
  }

  /**
   * Retired: the trial now starts through Stripe Checkout (Starter, card
   * required). Kept as a harmless no-op because older app versions still
   * call it on first dashboard open — it stamps nothing and returns the
   * account.
   */
  async startTrial(userId: string): Promise<Account> {
    return this.getOrCreateAccount(userId)
  }

  private toCamel(row: Record<string, unknown>): Account {
    const planId = (row.plan_id as string) ?? 'free'
    const trialEndsAt = (row.trial_ends_at as string | null) ?? null

    let effectivePlanId = planId
    if (planId === 'free' && trialEndsAt !== null) {
      const ends = Date.parse(trialEndsAt)
      if (!Number.isNaN(ends) && ends > Date.now()) effectivePlanId = 'starter'
    }

    return {
      id: row.id as string,
      userId: row.user_id as string,
      planId,
      effectivePlanId,
      onboardingComplete: row.onboarding_complete === true,
      trialStartedAt: (row.trial_started_at as string | null) ?? null,
      trialEndsAt,
      dataAccess: dataAccessFor(row),
      trialEligible: isTrialEligible(row),
      createdAt: row.created_at as string,
      updatedAt: row.updated_at as string,
    }
  }
}
