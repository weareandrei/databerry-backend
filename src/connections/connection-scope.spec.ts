import {
  ConnectionScopeService,
  isInProjectScope,
  orderTrafficCandidates,
  type ScopedConnection,
} from './connection-scope'

const P = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'

const conn = (id: string, type: string, project_id: string | null, created_at = '2026-01-01'): ScopedConnection => ({
  id,
  type,
  project_id,
  created_at,
})

describe('isInProjectScope', () => {
  it('counts Common only for revenue and list', () => {
    expect(isInProjectScope(null, P, 'revenue')).toBe(true)
    expect(isInProjectScope(null, P, 'list')).toBe(true)
    expect(isInProjectScope(null, P, 'traffic')).toBe(false)
    expect(isInProjectScope(null, P, 'people')).toBe(false)
  })

  it('never counts another project', () => {
    for (const purpose of ['traffic', 'revenue', 'people', 'list'] as const) {
      expect(isInProjectScope(OTHER, P, purpose)).toBe(false)
      expect(isInProjectScope(P, P, purpose)).toBe(true)
    }
  })
})

describe('orderTrafficCandidates', () => {
  it('puts the preferred connection first, even when it is Common', () => {
    const pref = conn('pref', 'posthog', null)
    const out = orderTrafficCandidates([conn('ga', 'google_analytics', P)], pref, P)
    expect(out.map(c => c.id)).toEqual(['pref', 'ga'])
  })

  it('ignores a preferred connection of another project or a non-traffic type', () => {
    expect(orderTrafficCandidates([], conn('x', 'posthog', OTHER), P)).toEqual([])
    expect(orderTrafficCandidates([], conn('s', 'stripe', null), P)).toEqual([])
  })

  it('then prefers GA over PostHog, oldest first, and never includes Common', () => {
    const out = orderTrafficCandidates(
      [
        conn('ph', 'posthog', P, '2025-01-01'),
        conn('ga-new', 'google_analytics', P, '2026-02-01'),
        conn('ga-old', 'google_analytics', P, '2026-01-01'),
        conn('common', 'google_analytics', null),
      ],
      null,
      P,
    )
    expect(out.map(c => c.id)).toEqual(['ga-old', 'ga-new', 'ph'])
  })

  it('does not list the preferred connection twice', () => {
    const ga = conn('ga', 'google_analytics', P)
    expect(orderTrafficCandidates([ga], ga, P).map(c => c.id)).toEqual(['ga'])
  })
})

describe('ConnectionScopeService.resolveProjectConnections', () => {
  function make(rows: ScopedConnection[]) {
    const calls: string[] = []
    const builder: Record<string, unknown> = {}
    for (const m of ['select', 'eq', 'in', 'or']) {
      builder[m] = jest.fn((...args: unknown[]) => {
        calls.push(`${m}:${JSON.stringify(args)}`)
        return builder
      })
    }
    builder.order = jest.fn(async () => ({ data: rows, error: null }))
    const supabase = { getClient: () => ({ from: () => builder }) }
    const userSettings = { get: jest.fn(async () => ({ preferredTrafficConnectionId: null })) }
    return { svc: new ConnectionScopeService(supabase as never, userSettings as never), calls }
  }

  it('includes Common for revenue', async () => {
    const { svc, calls } = make([])
    await svc.resolveProjectConnections('u', P, 'revenue')
    expect(calls).toContain(`or:${JSON.stringify([`project_id.eq.${P},project_id.is.null`])}`)
    expect(calls).toContain(`in:${JSON.stringify(['type', ['stripe', 'stripe_manual', 'polar']])}`)
  })

  it('is project-only for people', async () => {
    const { svc, calls } = make([])
    await svc.resolveProjectConnections('u', P, 'people')
    expect(calls).toContain(`eq:${JSON.stringify(['project_id', P])}`)
    expect(calls.some(c => c.startsWith('or:'))).toBe(false)
  })

  it('returns nothing for a non-UUID project id (it goes into a filter string)', async () => {
    const { svc, calls } = make([conn('a', 'stripe', null)])
    await expect(svc.resolveProjectConnections('u', 'x,user_id.neq.u', 'revenue')).resolves.toEqual([])
    expect(calls).toEqual([])
  })
})
