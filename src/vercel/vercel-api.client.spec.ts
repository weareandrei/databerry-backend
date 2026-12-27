import { BadGatewayException, UnauthorizedException } from '@nestjs/common'
import { VercelApiClient } from './vercel-api.client'

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

let fetchMock: jest.SpyInstance
beforeEach(() => (fetchMock = jest.spyOn(global, 'fetch')))
afterEach(() => fetchMock.mockRestore())

/** Answers by path and `teamId`; `null` = 403. */
function vercel(routes: {
  teams: unknown[] | null
  personal: unknown[] | null
  byTeam?: Record<string, unknown[] | null>
}) {
  fetchMock.mockImplementation(async (raw: string) => {
    const url = new URL(raw)
    if (url.pathname === '/v2/teams')
      return routes.teams
        ? json({ teams: routes.teams, pagination: { next: null } })
        : json({}, 403)
    const team = url.searchParams.get('teamId')
    const list = team ? routes.byTeam?.[team] : routes.personal
    return list
      ? json({ projects: list, pagination: { next: null } })
      : json({ error: { code: 'forbidden' } }, 403)
  })
}

describe('VercelApiClient.listProjects', () => {
  it('lists personal and team projects', async () => {
    vercel({
      teams: [{ id: 't1', name: 'Acme' }],
      personal: [{ id: 'p1', name: 'blog' }],
      byTeam: { t1: [{ id: 'p2', name: 'acme-web' }] },
    })
    expect(await new VercelApiClient('tok').listProjects()).toEqual([
      { id: 'p1', name: 'blog' },
      { id: 'p2', name: 'acme-web', teamName: 'Acme' },
    ])
  })

  it('works with a token scoped to one team (personal scope refused)', async () => {
    vercel({ teams: null, personal: null })
    await expect(new VercelApiClient('tok').listProjects()).rejects.toBeInstanceOf(
      UnauthorizedException,
    )
    vercel({
      teams: [{ id: 't1', name: 'Acme' }],
      personal: null,
      byTeam: { t1: [{ id: 'p2', name: 'acme-web' }] },
    })
    expect(await new VercelApiClient('tok').listProjects()).toEqual([
      { id: 'p2', name: 'acme-web', teamName: 'Acme' },
    ])
  })

  it('is an empty list (not an error) for an account with no projects', async () => {
    vercel({ teams: [], personal: [] })
    expect(await new VercelApiClient('tok').listProjects()).toEqual([])
  })

  it('pages past 100 projects', async () => {
    let calls = 0
    fetchMock.mockImplementation(async (raw: string) => {
      const url = new URL(raw)
      if (url.pathname === '/v2/teams') return json({ teams: [], pagination: { next: null } })
      calls++
      const page = Array.from({ length: 100 }, (_, i) => ({
        id: `${url.searchParams.get('until') ?? 'a'}-${i}`,
        name: 'x',
      }))
      return json({
        projects: calls < 3 ? page : page.slice(0, 20),
        pagination: { next: calls < 3 ? 1700000000000 - calls : null },
      })
    })
    expect(await new VercelApiClient('tok').listProjects()).toHaveLength(220)
  })

  it('says Vercel is down on a 500, not that the token is wrong', async () => {
    fetchMock.mockImplementation(async () => json({}, 500))
    await expect(new VercelApiClient('tok').listProjects()).rejects.toBeInstanceOf(
      BadGatewayException,
    )
  })
})
