// The service imports the encryption module, which validates the key at import time.
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

import { BadRequestException, ForbiddenException, InternalServerErrorException } from '@nestjs/common'

jest.mock('../mcp/mcp-validate', () => ({
  validateMcpConnection: jest.fn(async () => {
    throw new Error("Couldn't reach the MCP server: ECONNREFUSED")
  }),
}))
jest.mock('../common/safe-outbound-url', () => ({
  ...jest.requireActual('../common/safe-outbound-url'),
  assertSafeOutboundUrl: jest.fn(async () => undefined),
  assertSafePosthogHost: jest.fn(async (h: string) => h),
}))
jest.mock('../posthog/connection/verify', () => ({
  verifyPosthogProjectAccess: jest.fn(async () => undefined),
}))

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { ConnectionsService } = require('./connections.service') as typeof import('./connections.service')
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { PlanLimitsService } = require('./plan-limits') as typeof import('./plan-limits')

function makeService(overrides: Record<string, jest.Mock> = {}) {
  const repo = {
    insert: jest.fn().mockResolvedValue({ data: { id: 'c1' }, error: null }),
    insertPosthog: jest.fn().mockResolvedValue({ error: null }),
    insertWebhook: jest.fn().mockResolvedValue({ error: null }),
    insertMcp: jest.fn().mockResolvedValue({ error: null }),
    deleteTypeRow: jest.fn().mockResolvedValue({ error: null }),
    deleteById: jest.fn().mockResolvedValue({ error: null }),
    findByIdWithJoins: jest.fn().mockResolvedValue({ data: { id: 'c1', type: 'posthog' }, error: null }),
    findAccountPlan: jest.fn().mockResolvedValue({ data: { plan_id: 'pro', trial_ends_at: null }, error: null }),
    findPlanLimits: jest.fn().mockResolvedValue({
      data: { name: 'Pro', max_connections_per_type: 10, allowed_connection_types: null, is_custom_plan: false },
      error: null,
    }),
    countByTypes: jest.fn().mockResolvedValue({ count: 0, error: null }),
    ...overrides,
  }
  const ownership = { assertProject: jest.fn() }
  const svc = new ConnectionsService(
    repo as never,
    {} as never,
    {} as never,
    ownership as never,
    new PlanLimitsService(repo as never),
  )
  return { svc, repo }
}

describe('ConnectionsService.createConnection', () => {
  it('rejects an incomplete config before inserting anything', async () => {
    const { svc, repo } = makeService()
    await expect(
      svc.createConnection({ name: 'PH', type: 'posthog', config: { projectId: '1' } }, 'u1'),
    ).rejects.toBeInstanceOf(BadRequestException)
    expect(repo.insert).not.toHaveBeenCalled()
  })

  it('rejects an unreachable MCP server before inserting anything', async () => {
    const { svc, repo } = makeService()
    await expect(
      svc.createConnection(
        { name: 'MCP', type: 'mcp', config: { serverUrl: 'https://mcp.example.com', authType: 'none' } },
        'u1',
      ),
    ).rejects.toThrow("Couldn't reach the MCP server")
    expect(repo.insert).not.toHaveBeenCalled()
  })

  it('removes the base row when the credential insert fails', async () => {
    const { svc, repo } = makeService({
      insertPosthog: jest.fn().mockResolvedValue({ error: { message: 'constraint' } }),
    })
    await expect(
      svc.createConnection(
        { name: 'PH', type: 'posthog', config: { apiKey: 'phx_1', projectId: '1', host: 'https://us.posthog.com' } },
        'u1',
      ),
    ).rejects.toBeInstanceOf(InternalServerErrorException)
    expect(repo.deleteTypeRow).toHaveBeenCalledWith('connections_posthog', 'c1')
    expect(repo.deleteById).toHaveBeenCalledWith('c1')
  })

  it('creates the base row and the credential row on success', async () => {
    const { svc, repo } = makeService()
    const out = await svc.createConnection({ name: 'Hook', type: 'webhook' }, 'u1')
    expect(out).toMatchObject({ id: 'c1' })
    expect(repo.insertWebhook).toHaveBeenCalledWith('c1')
    expect(repo.deleteById).not.toHaveBeenCalled()
  })

  it('stops the 11th webhook on Pro before inserting anything', async () => {
    const { svc, repo } = makeService({
      countByTypes: jest.fn().mockResolvedValue({ count: 10, error: null }),
    })
    await expect(svc.createConnection({ name: 'Hook', type: 'webhook' }, 'u1')).rejects.toThrow(
      'Your Pro plan allows up to 10 webhooks',
    )
    expect(repo.insert).not.toHaveBeenCalled()
  })

  it('allows the 10th webhook on Pro', async () => {
    const { svc, repo } = makeService({
      countByTypes: jest.fn().mockResolvedValue({ count: 9, error: null }),
    })
    await svc.createConnection({ name: 'Hook', type: 'webhook' }, 'u1')
    expect(repo.insertWebhook).toHaveBeenCalledWith('c1')
  })

  it('refuses webhooks on a plan that does not include them', async () => {
    const { svc, repo } = makeService({
      findAccountPlan: jest.fn().mockResolvedValue({ data: { plan_id: 'free', trial_ends_at: null }, error: null }),
      findPlanLimits: jest.fn().mockResolvedValue({
        data: { name: 'Free', max_connections_per_type: 1, allowed_connection_types: ['stripe'], is_custom_plan: false },
        error: null,
      }),
    })
    await expect(svc.createConnection({ name: 'Hook', type: 'webhook' }, 'u1')).rejects.toBeInstanceOf(
      ForbiddenException,
    )
    expect(repo.insert).not.toHaveBeenCalled()
  })

  it('counts a free account in its trial as Starter', async () => {
    const findPlanLimits = jest.fn().mockResolvedValue({
      data: { name: 'Starter', max_connections_per_type: 3, allowed_connection_types: null, is_custom_plan: false },
      error: null,
    })
    const { svc } = makeService({
      findAccountPlan: jest.fn().mockResolvedValue({
        data: { plan_id: 'free', trial_ends_at: new Date(Date.now() + 86_400_000).toISOString() },
        error: null,
      }),
      findPlanLimits,
    })
    await svc.createConnection({ name: 'Hook', type: 'webhook' }, 'u1')
    expect(findPlanLimits).toHaveBeenCalledWith('starter')
  })

  it('rejects a connection without its config instead of saving it bare', async () => {
    const { svc, repo } = makeService()
    await expect(svc.createConnection({ name: 'PH', type: 'posthog' }, 'u1')).rejects.toBeInstanceOf(
      BadRequestException,
    )
    expect(repo.insert).not.toHaveBeenCalled()
  })

  it('holds API-key connections to the per-type cap too, not only webhooks', async () => {
    const countByTypes = jest.fn().mockResolvedValue({ count: 1, error: null })
    const { svc, repo } = makeService({
      findAccountPlan: jest.fn().mockResolvedValue({ data: { plan_id: 'free', trial_ends_at: null }, error: null }),
      findPlanLimits: jest.fn().mockResolvedValue({
        data: {
          name: 'Free',
          max_connections_per_type: 1,
          allowed_connection_types: ['google_analytics', 'posthog', 'stripe', 'stripe_manual'],
          is_custom_plan: false,
        },
        error: null,
      }),
      countByTypes,
    })
    const err = await svc
      .createConnection(
        { name: 'PH', type: 'posthog', config: { apiKey: 'phx_1', projectId: '1', host: 'https://us.posthog.com' } },
        'u1',
      )
      .catch(e => e)
    expect(err).toBeInstanceOf(ForbiddenException)
    expect(err.getResponse()).toMatchObject({ error: 'PLAN_LIMIT_REACHED', resource: 'posthog', limit: 1 })
    expect(countByTypes).toHaveBeenCalledWith('u1', ['posthog'])
    expect(repo.insert).not.toHaveBeenCalled()
  })

  it('counts Stripe OAuth and manual-key connections as one allowance', async () => {
    const countByTypes = jest.fn().mockResolvedValue({ count: 10, error: null })
    const { svc } = makeService({ countByTypes })
    await expect(
      svc.createConnection({ name: 'S', type: 'stripe_manual', config: { apiKey: 'sk_test_1' } }, 'u1'),
    ).rejects.toBeInstanceOf(ForbiddenException)
    expect(countByTypes).toHaveBeenCalledWith('u1', ['stripe', 'stripe_manual'])
  })

  it('says which integration the plan leaves out (MCP on Free)', async () => {
    const { svc, repo } = makeService({
      findPlanLimits: jest.fn().mockResolvedValue({
        data: { name: 'Free', max_connections_per_type: 1, allowed_connection_types: ['posthog'], is_custom_plan: false },
        error: null,
      }),
    })
    const err = await svc
      .createConnection({ name: 'M', type: 'mcp', config: { serverUrl: 'https://x.example.com', authType: 'none' } }, 'u1')
      .catch(e => e)
    expect(err.getResponse()).toMatchObject({ error: 'PLAN_EXCLUDES_TYPE', resource: 'mcp' })
    expect(repo.insert).not.toHaveBeenCalled()
  })

  it('has no cap on a custom plan', async () => {
    const { svc, repo } = makeService({
      findPlanLimits: jest.fn().mockResolvedValue({
        data: { name: 'Enterprise', max_connections_per_type: 1, allowed_connection_types: null, is_custom_plan: true },
        error: null,
      }),
      countByTypes: jest.fn().mockResolvedValue({ count: 500, error: null }),
    })
    await svc.createConnection({ name: 'Hook', type: 'webhook' }, 'u1')
    expect(repo.insertWebhook).toHaveBeenCalled()
  })
})
