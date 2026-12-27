// The service imports the encryption module, which validates the key at import time.
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { ConnectionsService } = require('./connections.service') as typeof import('./connections.service')

function makeService(rows: Record<string, unknown>[], modes: jest.Mock) {
  const repo = {
    findByUserIdWithJoins: jest.fn().mockResolvedValue({ data: rows, error: null }),
    findStripeAccountModes: modes,
  }
  return new ConnectionsService(repo as never, {} as never, {} as never, {} as never, {} as never)
}

const posthog = {
  id: 'ph',
  type: 'posthog',
  connections_posthog: [{ project_id: 42, host: 'https://eu.posthog.com' }],
}
const stripe = (id: string, account: string) => ({
  id,
  type: 'stripe_manual',
  connections_stripe: null,
  connections_stripe_manual: { stripe_account_id: account },
})

describe('ConnectionsService.getConnections — provider ids', () => {
  it('returns the ids, whether the join is an array or an object', async () => {
    const modes = jest.fn().mockResolvedValue({
      data: [
        { id: 'acct_live', livemode: true },
        { id: 'acct_test', livemode: false },
      ],
      error: null,
    })
    const svc = makeService([posthog, stripe('s1', 'acct_live'), stripe('s2', 'acct_test')], modes)
    const [ph, live, test] = await svc.getConnections('u1')
    expect(ph).toMatchObject({ posthogHost: 'https://eu.posthog.com', posthogProjectId: '42' })
    expect(live).toMatchObject({ stripeAccountId: 'acct_live', stripeTestMode: false })
    expect(test).toMatchObject({ stripeAccountId: 'acct_test', stripeTestMode: true })
  })

  it('still lists connections when the Stripe mode lookup fails', async () => {
    const modes = jest.fn().mockResolvedValue({ data: null, error: { message: 'boom' } })
    const rows = await makeService([stripe('s1', 'acct_1')], modes).getConnections('u1')
    expect(rows[0]).toMatchObject({ id: 's1', stripeAccountId: 'acct_1', stripeTestMode: false })
  })

  it('skips the Stripe lookup without Stripe connections', async () => {
    const modes = jest.fn()
    await makeService([posthog], modes).getConnections('u1')
    expect(modes).not.toHaveBeenCalled()
  })
})
