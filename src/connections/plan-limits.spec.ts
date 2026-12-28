import { ForbiddenException, InternalServerErrorException } from '@nestjs/common'
import { connectionBucket, effectivePlanId, PlanLimitsService } from './plan-limits'

const FREE = {
  name: 'Free',
  max_projects: 1,
  max_connections_per_type: 1,
  allowed_connection_types: ['google_analytics', 'posthog', 'stripe', 'stripe_manual'],
  is_custom_plan: false,
}

function make(opts: {
  account?: { plan_id: string; trial_ends_at: string | null } | null
  plan?: Record<string, unknown> | null
  projects?: number
  connections?: number
  views?: number
  countError?: { message: string }
}) {
  const repo = {
    findAccountPlan: jest.fn().mockResolvedValue({ data: opts.account ?? null, error: null }),
    findPlanLimits: jest.fn().mockResolvedValue({ data: opts.plan === undefined ? FREE : opts.plan, error: null }),
    countProjects: jest
      .fn()
      .mockResolvedValue({ count: opts.projects ?? 0, error: opts.countError ?? null }),
    countByTypes: jest
      .fn()
      .mockResolvedValue({ count: opts.connections ?? 0, error: opts.countError ?? null }),
    countViewsInProject: jest
      .fn()
      .mockResolvedValue({ count: opts.views ?? 0, error: opts.countError ?? null }),
  }
  return { svc: new PlanLimitsService(repo as never), repo }
}

describe('effectivePlanId', () => {
  const now = Date.parse('2026-12-23T12:00:00Z')
  it('treats a free account inside its trial as Starter', () => {
    expect(effectivePlanId('free', '2026-12-25T00:00:00Z', now)).toBe('starter')
  })
  it('falls back to free once the trial is over, or without an account', () => {
    expect(effectivePlanId('free', '2026-12-01T00:00:00Z', now)).toBe('free')
    expect(effectivePlanId(null, null, now)).toBe('free')
  })
  it('never changes a paid plan', () => {
    expect(effectivePlanId('pro', '2026-12-25T00:00:00Z', now)).toBe('pro')
  })
})

describe('connectionBucket', () => {
  it('puts both Stripe variants in one bucket', () => {
    expect(connectionBucket('stripe')).toEqual(['stripe', 'stripe_manual'])
    expect(connectionBucket('stripe_manual')).toEqual(['stripe', 'stripe_manual'])
    expect(connectionBucket('posthog')).toEqual(['posthog'])
  })
})

describe('PlanLimitsService.assertCanAddProject', () => {
  it('lets a brand-new free user create the first project', async () => {
    const { svc } = make({ projects: 0 })
    await expect(svc.assertCanAddProject('u1')).resolves.toBeUndefined()
  })

  it('refuses the second project on Free with a code the app can branch on', async () => {
    const { svc } = make({ account: { plan_id: 'free', trial_ends_at: null }, projects: 1 })
    const err = await svc.assertCanAddProject('u1').catch(e => e)
    expect(err).toBeInstanceOf(ForbiddenException)
    expect(err.getResponse()).toEqual({
      statusCode: 403,
      error: 'PLAN_LIMIT_REACHED',
      message: 'Your Free plan allows up to 1 project. Remove one or upgrade to add another.',
      resource: 'project',
      planId: 'free',
      limit: 1,
    })
  })

  it('reads the Starter limits during the trial', async () => {
    const { svc, repo } = make({
      account: { plan_id: 'free', trial_ends_at: new Date(Date.now() + 86_400_000).toISOString() },
      plan: { ...FREE, name: 'Starter', max_projects: 3 },
      projects: 2,
    })
    await svc.assertCanAddProject('u1')
    expect(repo.findPlanLimits).toHaveBeenCalledWith('starter')
  })

  it('has no cap on a custom plan, or when the plan row is missing', async () => {
    await expect(
      make({ plan: { ...FREE, is_custom_plan: true, max_projects: 0 }, projects: 500 }).svc.assertCanAddProject('u1'),
    ).resolves.toBeUndefined()
    await expect(make({ plan: null, projects: 500 }).svc.assertCanAddProject('u1')).resolves.toBeUndefined()
  })

  it('answers 500 (not "allowed") when the count fails', async () => {
    const { svc } = make({ countError: { message: 'timeout' } })
    await expect(svc.assertCanAddProject('u1')).rejects.toBeInstanceOf(InternalServerErrorException)
  })
})

describe('PlanLimitsService.assertCanAddConnection', () => {
  it('refuses a type the plan leaves out before counting', async () => {
    const { svc, repo } = make({})
    const err = await svc.assertCanAddConnection('u1', 'sentry').catch(e => e)
    expect(err.getResponse()).toMatchObject({ error: 'PLAN_EXCLUDES_TYPE', resource: 'sentry', limit: null })
    expect(repo.countByTypes).not.toHaveBeenCalled()
  })

  it('refuses a second GA property connection on Free (OAuth types too)', async () => {
    const { svc } = make({ connections: 1 })
    const err = await svc.assertCanAddConnection('u1', 'google_analytics').catch(e => e)
    expect(err.getResponse()).toMatchObject({ error: 'PLAN_LIMIT_REACHED', limit: 1 })
  })

  it('uses the Pro number when the plan row is missing', async () => {
    await expect(make({ plan: null, connections: 9 }).svc.assertCanAddConnection('u1', 'mcp')).resolves.toBeUndefined()
    await expect(make({ plan: null, connections: 10 }).svc.assertCanAddConnection('u1', 'mcp')).rejects.toBeInstanceOf(
      ForbiddenException,
    )
  })
})

describe('PlanLimitsService.assertCanAddView', () => {
  const STARTER = { name: 'Starter', max_projects: 3, max_views_per_project: 20, is_custom_plan: false }

  it('allows up to the plan cap per project', async () => {
    const { svc, repo } = make({ account: { plan_id: 'starter', trial_ends_at: null }, plan: STARTER, views: 19 })
    await expect(svc.assertCanAddView('u1', 'p1')).resolves.toBeUndefined()
    expect(repo.countViewsInProject).toHaveBeenCalledWith('u1', 'p1')
  })

  it('refuses the 21st view on Starter with PLAN_LIMIT_REACHED / view', async () => {
    const { svc } = make({ account: { plan_id: 'starter', trial_ends_at: null }, plan: STARTER, views: 20 })
    const err = await svc.assertCanAddView('u1', 'p1').catch(e => e)
    expect(err).toBeInstanceOf(ForbiddenException)
    expect(err.getResponse()).toMatchObject({
      statusCode: 403,
      error: 'PLAN_LIMIT_REACHED',
      resource: 'view',
      planId: 'starter',
      limit: 20,
    })
  })

  it('treats a null cap (Pro) as unlimited without counting', async () => {
    const { svc, repo } = make({
      account: { plan_id: 'pro', trial_ends_at: null },
      plan: { name: 'Pro', max_views_per_project: null },
      views: 500,
    })
    await expect(svc.assertCanAddView('u1', 'p1')).resolves.toBeUndefined()
    expect(repo.countViewsInProject).not.toHaveBeenCalled()
  })
})
