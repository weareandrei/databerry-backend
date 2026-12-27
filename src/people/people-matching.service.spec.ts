import { PeopleMatchingService } from './people-matching.service'

const ok = <T>(data: T) => Promise.resolve({ data, error: null })

function make(matches: string[]) {
  const repo = {
    findMatchingPersonIds: jest.fn(() => ok(matches.map(person_id => ({ person_id })))),
    insert: jest.fn(() => ok({ id: 'new-person' })),
    findIdsForMerge: jest.fn((_u, ids: string[]) => ok([...ids].sort().map(id => ({ id })))),
    updateEventPersonIdForLosers: jest.fn(() => ok(null)),
    findIdentifiersByPersonIds: jest.fn(() =>
      ok([{ id: 'ident-1', source: 'posthog', external_id: 'd2' }]),
    ),
    updateIdentifierPersonId: jest.fn(() => ok(null)),
    deleteIdentifierById: jest.fn(() => ok(null)),
    deleteByIds: jest.fn(() => ok(null)),
    resetActivityState: jest.fn(() => ok(null)),
    upsertIdentifiers: jest.fn(() => ok(null)),
    findEnrichmentFields: jest.fn(() =>
      ok({
        primary_email: null,
        display_name: null,
        country: null,
        initial_source: 'direct',
        last_seen_at: '2026-12-01T00:00:00+00:00',
      }),
    ),
    update: jest.fn(() => ok(null)),
  }
  return { svc: new PeopleMatchingService(repo as never), repo }
}

describe('PeopleMatchingService.upsertPerson', () => {
  it('creates a person when nothing matches, with the email lower-cased', async () => {
    const { svc, repo } = make([])
    expect(
      await svc.upsertPerson('u', 'p', {
        identifiers: [{ source: 'stripe', externalId: 'cus_1' }],
        email: ' Ann@X.com ',
      }),
    ).toBe('new-person')
    expect(repo.insert).toHaveBeenCalledWith(
      expect.objectContaining({ primary_email: 'ann@x.com', user_id: 'u', project_id: 'p' }),
    )
    const attached = (repo.upsertIdentifiers.mock.calls[0] as unknown[])[0] as {
      source: string
      external_id: string
    }[]
    expect(attached.map(a => `${a.source}:${a.external_id}`)).toEqual([
      'stripe:cus_1',
      'email:ann@x.com',
    ])
  })

  it('merges two people into the oldest and has the survivor’s activity read again', async () => {
    const { svc, repo } = make(['person-b', 'person-a'])
    expect(
      await svc.upsertPerson('u', 'p', {
        identifiers: [{ source: 'email', externalId: 'ann@x.com' }],
      }),
    ).toBe('person-a')
    expect(repo.updateEventPersonIdForLosers).toHaveBeenCalledWith('u', 'person-a', ['person-b'])
    expect(repo.deleteByIds).toHaveBeenCalledWith('u', ['person-b'])
    expect(repo.resetActivityState).toHaveBeenCalledWith('u', 'person-a')
  })

  it('upgrades a "direct" first source and moves last seen forward only', async () => {
    const { svc, repo } = make(['person-a'])
    await svc.upsertPerson('u', 'p', {
      identifiers: [{ source: 'posthog', externalId: 'd1' }],
      initialSource: 'producthunt',
      lastSeenAt: '2026-11-01T00:00:00Z',
    })
    expect(repo.update).toHaveBeenCalledWith('u', 'person-a', { initial_source: 'producthunt' })
  })

  it('refuses an observation with nothing to match on', async () => {
    await expect(
      make([]).svc.upsertPerson('u', 'p', { identifiers: [{ source: 'email', externalId: '  ' }] }),
    ).rejects.toThrow()
  })
})
