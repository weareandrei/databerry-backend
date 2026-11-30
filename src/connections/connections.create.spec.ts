// The service imports the encryption module, which validates the key at import time.
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

import { BadRequestException, InternalServerErrorException } from '@nestjs/common'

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

function makeService(overrides: Record<string, jest.Mock> = {}) {
  const repo = {
    insert: jest.fn().mockResolvedValue({ data: { id: 'c1' }, error: null }),
    insertPosthog: jest.fn().mockResolvedValue({ error: null }),
    insertWebhook: jest.fn().mockResolvedValue({ error: null }),
    insertMcp: jest.fn().mockResolvedValue({ error: null }),
    deleteTypeRow: jest.fn().mockResolvedValue({ error: null }),
    deleteById: jest.fn().mockResolvedValue({ error: null }),
    findByIdWithJoins: jest.fn().mockResolvedValue({ data: { id: 'c1', type: 'posthog' }, error: null }),
    ...overrides,
  }
  const ownership = { assertProject: jest.fn() }
  const svc = new ConnectionsService(repo as never, {} as never, {} as never, ownership as never)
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
})
