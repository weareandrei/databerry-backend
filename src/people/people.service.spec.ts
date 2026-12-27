jest.mock('./live/posthog-activity.service', () => ({ PosthogActivityService: class {} }))
jest.mock('./activity/people-activity.service', () => ({ PeopleActivityService: class {} }))

import { PeopleRepository } from './people.repository'
import { PeopleService } from './people.service'

/** A Supabase query builder that records the calls made on it. */
function recordingClient() {
  const calls: [string, unknown[]][] = []
  const builder: Record<string, unknown> = {}
  for (const m of ['from', 'select', 'eq', 'order', 'limit', 'or', 'delete', 'in']) {
    builder[m] = (...args: unknown[]) => (calls.push([m, args]), builder)
  }
  builder.then = (resolve: (v: unknown) => void) => resolve({ data: [], error: null })
  return { client: builder, calls }
}

describe('PeopleRepository.listByProject search', () => {
  it('keeps commas and brackets inside the searched value', async () => {
    const { client, calls } = recordingClient()
    const repo = new PeopleRepository({ getClient: () => client } as never)
    await repo.listByProject('u1', 'p1', { limit: 10, search: '%Smith, John (CEO)%' })
    const or = calls.find(c => c[0] === 'or')![1][0]
    expect(or).toBe(
      'primary_email.ilike."%Smith, John (CEO)%",display_name.ilike."%Smith, John (CEO)%"',
    )
    // Still only this user's people in this project.
    expect(calls.filter(c => c[0] === 'eq').map(c => c[1])).toEqual([
      ['user_id', 'u1'],
      ['project_id', 'p1'],
    ])
  })

  it('escapes quotes and backslashes', async () => {
    const { client, calls } = recordingClient()
    await new PeopleRepository({ getClient: () => client } as never).listByProject('u1', 'p1', {
      limit: 1,
      search: '%a"b\\c%',
    })
    expect(calls.find(c => c[0] === 'or')![1][0]).toContain('"%a\\"b\\\\c%"')
  })
})

describe('PeopleService.listPeople limit', () => {
  const make = () => {
    const repo = { listByProject: jest.fn(async () => ({ data: [], error: null })) }
    return { svc: new PeopleService(repo as never, {} as never, {} as never), repo }
  }

  it.each([
    [undefined, 100],
    [Number('abc'), 100],
    [0, 1],
    [10_000, 500],
    [25.7, 25],
  ])('limit %p → %p', async (given, used) => {
    const { svc, repo } = make()
    await svc.listPeople('u', 'p', { limit: given })
    expect(repo.listByProject).toHaveBeenCalledWith('u', 'p', { limit: used, search: undefined })
  })
})
