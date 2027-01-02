import { BadRequestException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common'
import { SupabaseService } from '../supabase/supabase.service'
import { DataAccessService } from '../billing/data-access.service'
import { dataAccessFor } from '../billing/data-access'

export interface AdminUser {
  id: string
  email: string | null
  createdAt: string
  lastSignInAt: string | null
  planId: string
  /** Paying through a Polar subscription (vs. a plan set by hand, a trial, or free). */
  paying: boolean
  trialEndsAt: string | null
  /** Data is readable (paid plan or live trial). */
  active: boolean
  projects: number
}

export interface AdminPlan {
  id: string
  name: string
}

/** The plans sold today, in order; older plans stay in the table but aren't offered. */
const CURRENT_PLANS = ['free', 'starter', 'pro']

const ACCOUNT_COLS =
  'user_id, plan_id, trial_started_at, trial_ends_at, stripe_subscription_id, polar_subscription_id, subscription_ended_at'

@Injectable()
export class AdminService {
  private readonly logger = new Logger(AdminService.name)

  constructor(
    private readonly supabaseService: SupabaseService,
    @Optional() private readonly dataAccess?: DataAccessService,
  ) {}

  private get db() {
    return this.supabaseService.getClient()
  }

  async plans(): Promise<AdminPlan[]> {
    const { data, error } = await this.db.from('subscriptions').select('id, name').order('id')
    if (error) throw new Error(`plans read failed: ${error.message}`)
    const names = new Map((data ?? []).map(r => [r.id as string, (r.name as string) || (r.id as string)]))
    return CURRENT_PLANS.map(id => ({ id, name: names.get(id) ?? id[0].toUpperCase() + id.slice(1) }))
  }

  async users(): Promise<AdminUser[]> {
    const authUsers: { id: string; email?: string; created_at: string; last_sign_in_at?: string | null }[] = []
    for (let page = 1; page <= 50; page++) {
      const { data, error } = await this.db.auth.admin.listUsers({ page, perPage: 1000 })
      if (error) throw new Error(`users read failed: ${error.message}`)
      authUsers.push(...data.users)
      if (data.users.length < 1000) break
    }

    const ids = authUsers.map(u => u.id)
    const accounts = new Map<string, Record<string, unknown>>()
    const projects = new Map<string, number>()
    for (let i = 0; i < ids.length; i += 300) {
      const chunk = ids.slice(i, i + 300)
      const [acc, proj] = await Promise.all([
        this.db.from('accounts').select(ACCOUNT_COLS).in('user_id', chunk),
        this.db.from('projects').select('user_id').in('user_id', chunk),
      ])
      if (acc.error) throw new Error(`accounts read failed: ${acc.error.message}`)
      for (const a of acc.data ?? []) accounts.set(a.user_id as string, a)
      for (const p of proj.data ?? []) projects.set(p.user_id as string, (projects.get(p.user_id as string) ?? 0) + 1)
    }

    return authUsers.map(u => {
      const a = accounts.get(u.id) ?? {}
      return {
        id: u.id,
        email: u.email ?? null,
        createdAt: u.created_at,
        lastSignInAt: u.last_sign_in_at ?? null,
        planId: (a.plan_id as string | null) ?? 'free',
        paying: !!a.polar_subscription_id,
        trialEndsAt: (a.trial_ends_at as string | null) ?? null,
        active: dataAccessFor(a).active,
        projects: projects.get(u.id) ?? 0,
      }
    })
  }

  /** Put a user on a plan at no charge. A plan set by hand is never undone by Polar's events. */
  async setPlan(userId: string, planId: string): Promise<void> {
    const plans = await this.plans()
    if (!plans.some(p => p.id === planId)) throw new BadRequestException(`Unknown plan: ${planId}`)

    const { data: user } = await this.db.auth.admin.getUserById(userId)
    if (!user?.user) throw new NotFoundException('User not found')

    const { error } = await this.db
      .from('accounts')
      .upsert({ user_id: userId, plan_id: planId }, { onConflict: 'user_id' })
    if (error) throw new Error(`plan change failed: ${error.message}`)
    this.dataAccess?.invalidate(userId)
    this.logger.log(`Admin set plan of ${userId} to ${planId}`)
  }
}
