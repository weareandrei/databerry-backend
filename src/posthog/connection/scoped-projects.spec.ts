import { listScopedPosthogProjects } from './scoped-projects'
import { safeFetch } from '../../common/safe-outbound-url'

jest.mock('../../common/safe-outbound-url', () => ({
  POSTHOG_CLOUD_HOSTS: [],
  safeFetch: jest.fn(),
}))

const mockFetch = safeFetch as jest.MockedFunction<typeof safeFetch>
const json = (status: number, body: unknown) =>
  ({ ok: status < 300, status, json: async () => body }) as unknown as Response

describe('listScopedPosthogProjects', () => {
  beforeEach(() => mockFetch.mockReset())

  it('loads each project a scoped key is limited to', async () => {
    mockFetch.mockImplementation(async url => {
      if (String(url).endsWith('/api/personal_api_keys/@current/')) {
        return json(200, { scoped_teams: [12, 34] })
      }
      if (String(url).endsWith('/api/projects/12/')) return json(200, { id: 12, name: 'Web' })
      if (String(url).endsWith('/api/projects/34/')) return json(200, { id: 34, name: 'App', organization: 'org' })
      return json(404, {})
    })
    await expect(listScopedPosthogProjects('https://us.posthog.com/', 'phx_k')).resolves.toEqual([
      { id: '12', name: 'Web', organization: null },
      { id: '34', name: 'App', organization: 'org' },
    ])
    expect(mockFetch).toHaveBeenCalledWith(
      'https://us.posthog.com/api/personal_api_keys/@current/',
      { headers: { Authorization: 'Bearer phx_k' } },
      expect.anything(),
    )
  })

  it('returns null for an unscoped key', async () => {
    mockFetch.mockResolvedValue(json(200, { scoped_teams: null }))
    await expect(listScopedPosthogProjects('https://us.posthog.com', 'phx_k')).resolves.toBeNull()
  })

  it('returns null when PostHog rejects the key', async () => {
    mockFetch.mockResolvedValue(json(401, {}))
    await expect(listScopedPosthogProjects('https://us.posthog.com', 'phx_k')).resolves.toBeNull()
  })

  it('skips projects it cannot read and returns null if none are left', async () => {
    mockFetch.mockImplementation(async url =>
      String(url).includes('@current') ? json(200, { scoped_teams: [7] }) : json(403, {}),
    )
    await expect(listScopedPosthogProjects('https://us.posthog.com', 'phx_k')).resolves.toBeNull()
  })
})
