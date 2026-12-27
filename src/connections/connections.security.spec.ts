// The service imports the encryption module, which validates the key at import time.
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

import { NotFoundException } from '@nestjs/common'
import { ConnectionsRepository } from './connections.repository'
import { CreateConnectionBody } from './connections.schemas'

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { ConnectionsService } = require('./connections.service') as typeof import('./connections.service')

/** Records every PostgREST builder call so tests can see the filters a query used. */
function fakeSupabase(result: unknown = { data: null, error: null }) {
  const calls: { table: string; ops: [string, unknown[]][] }[] = []
  const client = {
    from(table: string) {
      const entry = { table, ops: [] as [string, unknown[]][] }
      calls.push(entry)
      const builder: Record<string, unknown> = {}
      for (const op of ['select', 'insert', 'update', 'delete', 'eq', 'in', 'is', 'order', 'limit', 'single', 'maybeSingle', 'gte']) {
        builder[op] = (...args: unknown[]) => {
          entry.ops.push([op, args])
          return builder
        }
      }
      builder.then = (resolve: (v: unknown) => unknown) => resolve(result)
      return builder
    },
  }
  return { supabase: { getClient: () => client }, calls }
}

const SECRET_COLUMNS = ['api_key', 'api_token', 'access_token', 'refresh_token', 'auth_credential', 'extra_headers']

describe('ConnectionsRepository — what reaches the client', () => {
  it('never selects a credential column for the connection list or detail', () => {
    const { supabase, calls } = fakeSupabase()
    const repo = new ConnectionsRepository(supabase as never)
    void repo.findByUserIdWithJoins('u1')
    void repo.findByIdWithJoins('c1', 'u1')
    for (const call of calls) {
      const select = String(call.ops.find(([op]) => op === 'select')?.[1][0])
      for (const column of SECRET_COLUMNS) expect(select).not.toContain(column)
    }
  })

  it('scopes every write by the signed-in user', () => {
    const { supabase, calls } = fakeSupabase()
    const repo = new ConnectionsRepository(supabase as never)
    void repo.delete('c1', 'u1')
    void repo.updateName('c1', 'u1', 'x')
    void repo.updateProjectId('c1', 'u1', null)
    void repo.findByIdWithJoins('c1', 'u1')
    for (const call of calls) {
      expect(call.ops).toContainEqual(['eq', ['user_id', 'u1']])
      expect(call.ops).toContainEqual(['eq', ['id', 'c1']])
    }
  })
})

describe('ConnectionsService — secrets never leave', () => {
  it('drops credentials even if a join hands them over', async () => {
    const row = {
      id: 'c1',
      type: 'posthog',
      user_id: 'u1',
      access_token: 'plain-oauth-token',
      connections_posthog: [{ project_id: 7, host: 'https://us.posthog.com', api_key: 'v1:secret-blob' }],
      connections_mcp: { server_url: 'https://mcp.example.com', auth_type: 'bearer', auth_credential: 'v1:mcp' },
      connections_stripe_manual: { stripe_account_id: 'acct_1', api_key: 'v1:sk' },
    }
    const repo = {
      findByUserIdWithJoins: jest.fn().mockResolvedValue({ data: [row], error: null }),
      findStripeAccountModes: jest.fn().mockResolvedValue({ data: [], error: null }),
    }
    const svc = new ConnectionsService(repo as never, {} as never, {} as never, {} as never, {} as never)
    const json = JSON.stringify(await svc.getConnections('u1'))
    for (const secret of ['plain-oauth-token', 'v1:secret-blob', 'v1:mcp', 'v1:sk']) {
      expect(json).not.toContain(secret)
    }
    expect(json).toContain('acct_1')
  })
})

describe('ConnectionsService — another user’s ids', () => {
  function make() {
    const repo = {
      // A foreign id matches nothing once scoped by user_id.
      findByIdWithJoins: jest.fn().mockResolvedValue({ data: null, error: { message: 'no rows' } }),
      findByUserIdWithJoins: jest.fn(),
      findWebhookKeysByConnectionId: jest.fn(),
      revokeWebhookKey: jest.fn(),
      insertWebhookKey: jest.fn(),
      findWebhookEvents: jest.fn(),
      updateWebhookPushNotifications: jest.fn(),
    }
    const ownership = {
      assertProject: jest.fn().mockRejectedValue(new NotFoundException('Project not found')),
    }
    const svc = new ConnectionsService(repo as never, {} as never, {} as never, ownership as never, {} as never)
    return { svc, repo }
  }

  it('404s a foreign project filter before listing anything', async () => {
    const { svc, repo } = make()
    await expect(svc.getConnections('u1', 'foreign-project')).rejects.toBeInstanceOf(NotFoundException)
    expect(repo.findByUserIdWithJoins).not.toHaveBeenCalled()
  })

  it('404s webhook keys / events / settings of a foreign connection without touching them', async () => {
    const { svc, repo } = make()
    await expect(svc.getWebhookKeys('foreign', 'u1')).rejects.toBeInstanceOf(NotFoundException)
    await expect(svc.createWebhookKey('foreign', 'k', 'u1')).rejects.toBeInstanceOf(NotFoundException)
    await expect(svc.revokeWebhookKey('foreign', 'k1', 'u1')).rejects.toBeInstanceOf(NotFoundException)
    await expect(svc.getWebhookEvents('foreign', 'u1', 50)).rejects.toBeInstanceOf(NotFoundException)
    await expect(
      svc.updateWebhookSettings('foreign', 'u1', { pushNotifications: false }),
    ).rejects.toBeInstanceOf(NotFoundException)
    expect(repo.findWebhookKeysByConnectionId).not.toHaveBeenCalled()
    expect(repo.insertWebhookKey).not.toHaveBeenCalled()
    expect(repo.revokeWebhookKey).not.toHaveBeenCalled()
    expect(repo.findWebhookEvents).not.toHaveBeenCalled()
    expect(repo.updateWebhookPushNotifications).not.toHaveBeenCalled()
  })

  it('only returns the key once, and only its prefix afterwards', async () => {
    const repo = {
      findByIdWithJoins: jest.fn().mockResolvedValue({ data: { id: 'c1', type: 'webhook' }, error: null }),
      findStripeAccountModes: jest.fn(),
      insertWebhookKey: jest.fn().mockImplementation(async (row: Record<string, string>) => ({
        data: { id: 'k1', name: row.name, key_prefix: row.key_prefix, created_at: 'now', key_hash: row.key_hash },
        error: null,
      })),
      findWebhookKeysByConnectionId: jest.fn().mockResolvedValue({
        data: [{ id: 'k1', name: 'n', key_prefix: 'kwh_abcd1234', key_hash: 'deadbeef', revoked_at: null, created_at: 'now' }],
        error: null,
      }),
    }
    const svc = new ConnectionsService(repo as never, {} as never, {} as never, {} as never, {} as never)
    const created = await svc.createWebhookKey('c1', 'n', 'u1')
    expect(created.key).toMatch(/^kwh_[0-9a-f]{32}$/)
    // Only the hash is stored.
    expect(repo.insertWebhookKey.mock.calls[0][0]).not.toHaveProperty('key')
    expect(repo.insertWebhookKey.mock.calls[0][0].key_hash).not.toBe(created.key)
    const listed = JSON.stringify(await svc.getWebhookKeys('c1', 'u1'))
    expect(listed).not.toContain('deadbeef')
    expect(listed).not.toContain(created.key)
  })
})

describe('CreateConnectionBody', () => {
  it.each(['posthog', 'stripe_manual', 'webhook', 'vercel', 'mcp'])('accepts %s', type => {
    expect(CreateConnectionBody.safeParse({ name: 'x', type }).success).toBe(true)
  })

  it.each(['google_analytics', 'calendly', 'sentry', 'stripe', 'anything'])(
    'refuses %s (OAuth types are created by their callbacks)',
    type => {
      expect(CreateConnectionBody.safeParse({ name: 'x', type }).success).toBe(false)
    },
  )

  it('refuses a foreign-looking project id that is not a UUID', () => {
    expect(CreateConnectionBody.safeParse({ name: 'x', type: 'webhook', projectId: '1 or 1=1' }).success).toBe(false)
  })
})
