// Every collaborator is mocked: no DB, no PostHog, no Stripe.
const queryHogql = jest.fn()
jest.mock('../posthog/posthog-api.client', () => ({
  PosthogApiClient: jest.fn().mockImplementation(() => ({ queryHogql })),
}))
const storage = {
  getStripeAccountIdForConnection: jest.fn(),
  getConnectionProductFilter: jest.fn(async () => null),
  fetchAccountCharges: jest.fn(),
}
jest.mock('../stripe/views/storage-queries', () => storage)
for (const path of [
  '../connections/connections.repository',
  '../connections/connection-health.service',
  '../stripe/stripe.repository',
  '../views/views.repository',
  '../posthog/connection/credentials',
  '../common/user-timezone.service',
  '../common/cron-lock.service',
]) {
  jest.mock(path, () => ({}))
}

import { SchedulerService } from './scheduler.service'

const row = (type: string, config: Record<string, unknown> = {}) => ({
  id: `row-${type}`,
  view_id: 'v1',
  created_at: '2026-12-08',
  views: { type: 'x', connection_id: 'conn-1', config, user_id: 'u1', connections: { type } },
})

function make(rows: unknown[]) {
  const views = {
    findPendingSyncRows: jest.fn(async () => ({ data: rows, error: null })),
    markValueSynced: jest.fn(async () => ({ error: null })),
  }
  const creds = {
    getCredentials: jest.fn(async () => ({ apiKey: 'k', projectId: '1', host: 'h' })),
  }
  const health = { markOk: jest.fn(), markFailure: jest.fn() }
  const tz = { forUser: jest.fn(async () => 'Europe/Berlin') }
  const cronLock = {
    runExclusive: jest.fn(
      async (_n: string, _t: number, fn: () => Promise<void>) => (await fn(), true),
    ),
  }
  const svc = new SchedulerService(
    views as never,
    creds as never,
    {} as never,
    {} as never,
    tz as never,
    cronLock as never,
    health as never,
  )
  return { svc, views, health, cronLock }
}

beforeEach(() => jest.clearAllMocks())

describe('SchedulerService.syncPendingViews', () => {
  it('stores the PostHog count for the owner’s local day', async () => {
    queryHogql.mockResolvedValueOnce({ results: [[42]] })
    const { svc, views, health } = make([row('posthog', { eventName: 'signup' })])
    await svc.syncPendingViews()
    expect(views.markValueSynced).toHaveBeenCalledWith('row-posthog', '42')
    expect(health.markOk).toHaveBeenCalledWith('conn-1')
    expect(queryHogql.mock.calls[0][1]).toMatchObject({ eventName: 'signup' })
  })

  it('leaves a view with no event name unsynced instead of storing a made-up 0', async () => {
    const { svc, views } = make([row('posthog', {})])
    await svc.syncPendingViews()
    expect(views.markValueSynced).not.toHaveBeenCalled()
  })

  it('leaves a Stripe view with no account unsynced instead of storing 0', async () => {
    storage.getStripeAccountIdForConnection.mockResolvedValueOnce(null)
    const { svc, views } = make([row('stripe')])
    await svc.syncPendingViews()
    expect(views.markValueSynced).not.toHaveBeenCalled()
  })

  it('sums a day of Stripe charges', async () => {
    storage.getStripeAccountIdForConnection.mockResolvedValueOnce('acct_1')
    storage.fetchAccountCharges.mockResolvedValueOnce({ rows: [{ amount: 1000 }, { amount: 250 }] })
    const { svc, views } = make([row('stripe')])
    await svc.syncPendingViews()
    expect(views.markValueSynced).toHaveBeenCalledWith('row-stripe', '1250')
  })

  it('one failing row doesn’t stop the others, and a PostHog failure is recorded on the connection', async () => {
    queryHogql.mockRejectedValueOnce(new Error('429 Too Many Requests'))
    storage.getStripeAccountIdForConnection.mockResolvedValueOnce('acct_1')
    storage.fetchAccountCharges.mockResolvedValueOnce({ rows: [] })
    const { svc, views, health } = make([
      row('posthog', { eventName: 'signup' }),
      row('calendly'),
      row('stripe'),
    ])
    await svc.syncPendingViews()
    expect(health.markFailure).toHaveBeenCalledWith('conn-1', expect.any(Error))
    expect(views.markValueSynced.mock.calls).toEqual([['row-stripe', '0']])
  })

  it('runs under the cron lock', async () => {
    const { svc, cronLock } = make([])
    await svc.syncPendingViews()
    expect(cronLock.runExclusive).toHaveBeenCalledWith(
      'sync-pending-views',
      25 * 60,
      expect.any(Function),
    )
  })
})
