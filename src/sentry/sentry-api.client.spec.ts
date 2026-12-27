import {
  IntegrationReauthRequiredException,
  IntegrationUpstreamException,
} from '../common/integration-errors'
import { SentryApiClient } from './sentry-api.client'

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

let fetchMock: jest.SpyInstance
beforeEach(() => (fetchMock = jest.spyOn(global, 'fetch')))
afterEach(() => fetchMock.mockRestore())

const issue = (id: string) => ({
  id,
  title: `TypeError ${id}`,
  count: '12',
  level: 'error',
  status: 'unresolved',
  firstSeen: '2026-12-01T00:00:00Z',
  lastSeen: '2026-12-09T00:00:00Z',
  permalink: `https://acme.sentry.io/issues/${id}/`,
  // Fields we don't pass on.
  metadata: { filename: 'app.js' },
  assignedTo: { email: 'dev@acme.com' },
})

describe('SentryApiClient.listIssues', () => {
  it('asks for the org’s unresolved issues and passes on only what the tile shows', async () => {
    fetchMock.mockResolvedValueOnce(json([issue('1'), issue('2')]))
    const issues = await new SentryApiClient('tok', 'c1').listIssues('acme', '7d', 'frequent')
    const url = new URL(fetchMock.mock.calls[0][0])
    expect(url.pathname).toBe('/api/0/organizations/acme/issues/')
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      statsPeriod: '7d',
      sort: 'freq',
      query: 'is:unresolved',
      limit: '25',
    })
    expect(issues[0]).toEqual({
      id: '1',
      title: 'TypeError 1',
      count: '12',
      level: 'error',
      status: 'unresolved',
      firstSeen: '2026-12-01T00:00:00Z',
      lastSeen: '2026-12-09T00:00:00Z',
      permalink: 'https://acme.sentry.io/issues/1/',
    })
  })

  it('is an empty list for an org with no projects or no errors', async () => {
    fetchMock.mockResolvedValueOnce(json([]))
    expect(await new SentryApiClient('tok', 'c1').listIssues('acme')).toEqual([])
  })

  it('asks for reconnection when the token lost access or lacks a scope', async () => {
    fetchMock.mockResolvedValueOnce(
      json({ detail: 'You do not have permission to perform this action.' }, 403),
    )
    await expect(new SentryApiClient('tok', 'c1').listIssues('acme')).rejects.toBeInstanceOf(
      IntegrationReauthRequiredException,
    )
    fetchMock.mockResolvedValueOnce(json({ detail: 'Invalid token' }, 401))
    await expect(new SentryApiClient('tok', 'c1').listIssues('acme')).rejects.toBeInstanceOf(
      IntegrationReauthRequiredException,
    )
  })

  it('treats rate limits, outages and network errors as passing trouble', async () => {
    fetchMock.mockResolvedValueOnce(json({ detail: 'Rate limit exceeded' }, 429))
    await expect(new SentryApiClient('tok', 'c1').listIssues('acme')).rejects.toBeInstanceOf(
      IntegrationUpstreamException,
    )
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'))
    await expect(new SentryApiClient('tok', 'c1').listIssues('acme')).rejects.toBeInstanceOf(
      IntegrationUpstreamException,
    )
  })

  it('reports an org that no longer exists (404) as upstream, not a crash', async () => {
    fetchMock.mockResolvedValueOnce(json({ detail: 'The requested resource does not exist' }, 404))
    await expect(new SentryApiClient('tok', 'c1').listIssues('gone')).rejects.toBeInstanceOf(
      IntegrationUpstreamException,
    )
  })
})
