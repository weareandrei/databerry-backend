// The sync connectors import the encryption module, which validates the key at import time.
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

import { ConnectionHealthService } from '../connections/connection-health.service'
import { PosthogApiError } from '../posthog/posthog-api.client'

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { PeopleSyncService } = require('./people-sync.service') as typeof import('./people-sync.service')

const CONNECTION = { id: 'c1', type: 'posthog', project_id: 'p1' }

function make(syncError: unknown) {
  const posthogSync = { sync: jest.fn().mockRejectedValue(syncError) }
  const scope = { resolveProjectConnections: jest.fn().mockResolvedValue([CONNECTION]) }
  const update = jest.fn(() => ({ eq: jest.fn().mockResolvedValue({ error: null }) }))
  const health = new ConnectionHealthService({ getClient: () => ({ from: () => ({ update }) }) } as never)
  const jobs = { register: jest.fn(), durable: false }
  const svc = new PeopleSyncService(
    {} as never,
    {} as never,
    {} as never,
    posthogSync as never,
    health,
    scope as never,
    jobs as never,
  )
  return svc
}

describe('PeopleSyncService — per-connection errors sent to the browser', () => {
  it("never returns the provider's response body", async () => {
    const body = { detail: 'Internal error', trace: 'person_email=alice@example.com token=phx_secret123' }
    const result = await make(new PosthogApiError(500, body)).syncPeopleForProject('u1', 'p1')
    const [conn] = result.connections
    expect(conn.error).toBeDefined()
    expect(conn.error).not.toContain('alice@example.com')
    expect(conn.error).not.toContain('phx_secret123')
    expect(conn.errorKind).toBe('error')
  })

  it('tells the user what to do when the PostHog project is gone', async () => {
    const result = await make(new PosthogApiError(404, { detail: 'Not found.' })).syncPeopleForProject('u1', 'p1')
    expect(result.connections[0]).toMatchObject({
      processed: 0,
      errorKind: 'needs_setup',
      error: expect.stringMatching(/couldn't find this project/),
    })
  })

  it('flags a rejected key as needs_reauth', async () => {
    const result = await make(new PosthogApiError(401, 'bad')).syncPeopleForProject('u1', 'p1')
    expect(result.connections[0].errorKind).toBe('needs_reauth')
  })
})
