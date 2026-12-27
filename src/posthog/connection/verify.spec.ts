import { BadGatewayException, BadRequestException } from '@nestjs/common'
import { safeFetch } from '../../common/safe-outbound-url'
import { missingPosthogScopes, verifyPosthogProjectAccess } from './verify'
import { PosthogConnectionController } from './connection.controller'

jest.mock('../../common/safe-outbound-url', () => ({
  POSTHOG_CLOUD_HOSTS: ['us.posthog.com', 'eu.posthog.com', 'app.posthog.com'],
  safeFetch: jest.fn(),
  isPosthogCloudHost: (h: string) => /(us|eu|app)\.posthog\.com/.test(h),
  assertSafePosthogHost: async (h: string) => h.replace(/\/+$/, ''),
  UnsafeUrlError: class extends Error {},
}))

const mockFetch = safeFetch as jest.MockedFunction<typeof safeFetch>
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })
const HOST = 'https://us.posthog.com'

/** Route by URL: the project check, then the key's own description. */
function route(project: Response, current: Response | Error) {
  mockFetch.mockImplementation(async url => {
    if (String(url).endsWith('/api/personal_api_keys/@current/')) {
      if (current instanceof Error) throw current
      return current
    }
    return project
  })
}

beforeEach(() => mockFetch.mockReset())

describe('missingPosthogScopes', () => {
  it.each([
    [['*'], []],
    [['query:read', 'person:read', 'event_definition:read', 'project:read'], []],
    [['query:write', 'person:read', 'event_definition:write'], []],
    [['project:read'], ['query:read', 'person:read', 'event_definition:read']],
    [['query:read'], ['person:read', 'event_definition:read']],
    [undefined, []], // PostHog didn't say — don't block
  ])('%j → missing %j', (scopes, missing) => {
    expect(missingPosthogScopes(scopes)).toEqual(missing)
  })
})

describe('verifyPosthogProjectAccess', () => {
  it('accepts a full-access key', async () => {
    route(json(200, { id: 1 }), json(200, { scopes: ['*'] }))
    await expect(verifyPosthogProjectAccess(HOST, 'phx_k', '1')).resolves.toBeUndefined()
  })

  it('rejects a key that can see the project but lacks query:read — naming it', async () => {
    route(json(200, { id: 1 }), json(200, { scopes: ['project:read', 'person:read', 'event_definition:read'] }))
    const err = await verifyPosthogProjectAccess(HOST, 'phx_k', '1').catch(e => e)
    expect(err).toBeInstanceOf(BadRequestException)
    expect(err.message).toContain('query:read')
    expect(err.message).not.toContain('phx_k')
  })

  it('skips the scope check when PostHog will not describe the key (older self-hosted)', async () => {
    route(json(200, { id: 1 }), json(404, {}))
    await expect(verifyPosthogProjectAccess(HOST, 'phx_k', '1')).resolves.toBeUndefined()
    route(json(200, { id: 1 }), new Error('ECONNRESET'))
    await expect(verifyPosthogProjectAccess(HOST, 'phx_k', '1')).resolves.toBeUndefined()
  })

  it('a project key (phc_) is rejected before any request', async () => {
    await expect(verifyPosthogProjectAccess(HOST, 'phc_k', '1')).rejects.toThrow(/phx_/)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('401 → "key not accepted / check region"; 404 → "project not found"; 5xx → 502', async () => {
    route(json(401, { detail: 'Invalid personal API key.' }), json(200, {}))
    await expect(verifyPosthogProjectAccess(HOST, 'phx_k', '1')).rejects.toThrow(/region/)
    route(json(404, {}), json(200, {}))
    await expect(verifyPosthogProjectAccess(HOST, 'phx_k', '1')).rejects.toThrow(/wasn't found/)
    route(json(500, {}), json(200, {}))
    await expect(verifyPosthogProjectAccess(HOST, 'phx_k', '1')).rejects.toBeInstanceOf(BadGatewayException)
  })
})

describe('PosthogConnectionController.listProjects', () => {
  const controller = new PosthogConnectionController()

  it('reads every page of projects (agency accounts with > 100)', async () => {
    mockFetch
      .mockResolvedValueOnce(
        json(200, {
          results: [{ id: 1, name: 'A' }],
          next: 'https://evil.example.com/api/projects/?offset=100',
        }),
      )
      .mockResolvedValueOnce(json(200, { results: [{ id: 2, name: 'B', organization: 'o' }], next: null }))
    const res = await controller.listProjects({ apiKey: 'phx_k', host: HOST } as never)
    expect(res.projects.map(p => p.id)).toEqual(['1', '2'])
    // `next` from the body is re-rooted on the checked host.
    expect(mockFetch.mock.calls[1][0]).toBe(`${HOST}/api/projects/?offset=100`)
  })

  it('an account with no projects → empty list', async () => {
    mockFetch.mockResolvedValue(json(200, { results: [] }))
    await expect(controller.listProjects({ apiKey: 'phx_k', host: HOST } as never)).resolves.toEqual({ projects: [] })
  })

  it('an unreachable host is a 502 with a message, not a crash', async () => {
    mockFetch.mockRejectedValue(new Error('getaddrinfo ENOTFOUND'))
    await expect(
      controller.listProjects({ apiKey: 'phx_k', host: 'https://posthog.example.com' } as never),
    ).rejects.toBeInstanceOf(BadGatewayException)
  })
})
