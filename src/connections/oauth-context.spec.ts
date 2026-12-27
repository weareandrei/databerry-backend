import {
  buildOAuthRedirect,
  contextFromStateRow,
  OAuthContextService,
  sanitizeReturnTo,
} from './oauth-context'

describe('sanitizeReturnTo', () => {
  it.each([
    '/hub',
    '/hub/projects/abc?tab=overview',
    '/hub/connections#ga',
    '/onboarding',
    '/onboarding/step-2?x=1',
  ])('accepts %s', path => {
    expect(sanitizeReturnTo(path)).toBe(path)
  })

  it.each([
    '',
    'hub/projects',
    '/hubby',
    '/settings',
    '//evil.com/hub',
    '/hub//evil.com',
    '/hub/\\evil',
    'https://evil.com/hub',
    '/hub/javascript:alert(1)',
    '/hub/a b',
    '/hub/\nx',
    `/hub/${'a'.repeat(600)}`,
    42,
    null,
  ])('rejects %p', value => {
    expect(sanitizeReturnTo(value)).toBeNull()
  })
})

describe('buildOAuthRedirect', () => {
  const FE = 'https://app.example.com'

  it('defaults to /hub/connections with the provider params', () => {
    expect(buildOAuthRedirect(null, { calendly: 'connected', connectionId: 'c1', reconnected: null }, FE)).toBe(
      'https://app.example.com/hub/connections?calendly=connected&connectionId=c1',
    )
  })

  it('keeps the returnTo path, its query and hash', () => {
    expect(
      buildOAuthRedirect('/hub/projects/p1?tab=traffic#top', { google_analytics: 'select-property', connectionId: 'c1' }, FE),
    ).toBe('https://app.example.com/hub/projects/p1?tab=traffic&google_analytics=select-property&connectionId=c1#top')
  })

  it('ignores an unsafe returnTo', () => {
    expect(buildOAuthRedirect('//evil.com/hub', { stripe: 'error', reason: 'cancelled' }, FE)).toBe(
      'https://app.example.com/hub/connections?stripe=error&reason=cancelled',
    )
  })
})

describe('contextFromStateRow', () => {
  it('reads the context columns, re-validating returnTo', () => {
    expect(
      contextFromStateRow({ project_id: 'p1', reconnect_connection_id: null, return_to: '//evil.com' }),
    ).toEqual({ projectId: 'p1', reconnectConnectionId: null, returnTo: null })
  })

  it('treats a pre-script row (no columns) as no context', () => {
    expect(contextFromStateRow({ state: 's', user_id: 'u' })).toEqual({
      projectId: null,
      reconnectConnectionId: null,
      returnTo: null,
    })
  })
})

describe('OAuthContextService', () => {
  function make(insertResults: { error: { code?: string; message: string } | null }[]) {
    const insert = jest.fn()
    for (const r of insertResults) insert.mockResolvedValueOnce(r)
    const supabase = { getClient: () => ({ from: () => ({ insert }) }) }
    const ownership = {
      assertProject: jest.fn(),
      getOwnedConnection: jest.fn().mockResolvedValue({ id: 'c1', type: 'calendly', project_id: null }),
    }
    const planLimits = { assertCanAddConnection: jest.fn() }
    return {
      svc: new OAuthContextService(supabase as never, ownership as never, planLimits as never),
      insert,
      ownership,
      planLimits,
    }
  }

  it('falls back to a plain state insert when the context columns are missing', async () => {
    const { svc, insert } = make([{ error: { code: 'PGRST204', message: 'no column' } }, { error: null }])
    const ctx = { projectId: 'p1', reconnectConnectionId: null, returnTo: '/hub' }
    await expect(svc.insertState('calendly_oauth_state', { state: 's' }, ctx)).resolves.toEqual({ error: null })
    expect(insert.mock.calls[0][0]).toMatchObject({ state: 's', project_id: 'p1', return_to: '/hub' })
    expect(insert.mock.calls[1][0]).toEqual({ state: 's' })
  })

  it('validates start params: returnTo, project ownership and reconnect type', async () => {
    const { svc, ownership } = make([])
    await expect(svc.resolveStart('u', ['calendly'], { returnTo: 'https://evil.com' })).rejects.toThrow(/returnTo/)
    await expect(svc.resolveStart('u', ['sentry'], { reconnectConnectionId: 'c1' })).rejects.toThrow(/can't be reconnected/)
    await expect(
      svc.resolveStart('u', ['calendly'], { reconnectConnectionId: 'c1', projectId: 'p9', returnTo: '/hub/x' }),
    ).resolves.toEqual({ projectId: null, reconnectConnectionId: 'c1', returnTo: '/hub/x' })
    await expect(svc.resolveStart('u', ['calendly'], { projectId: 'p1' })).resolves.toEqual({
      projectId: 'p1',
      reconnectConnectionId: null,
      returnTo: null,
    })
    expect(ownership.assertProject).toHaveBeenCalledWith('p1', 'u')
  })

  it('checks the plan for a new connection, but not for a reconnect', async () => {
    const { svc, planLimits } = make([])
    await svc.resolveStart('u', ['calendly'], { reconnectConnectionId: 'c1' })
    expect(planLimits.assertCanAddConnection).not.toHaveBeenCalled()
    await svc.resolveStart('u', ['calendly'], {})
    expect(planLimits.assertCanAddConnection).toHaveBeenCalledWith('u', 'calendly')
  })

  it('refuses to start the OAuth flow when the plan is used up', async () => {
    const { svc, planLimits } = make([])
    planLimits.assertCanAddConnection.mockRejectedValue(new Error('PLAN_LIMIT_REACHED'))
    await expect(svc.resolveStart('u', ['google_analytics'], {})).rejects.toThrow('PLAN_LIMIT_REACHED')
  })
})
