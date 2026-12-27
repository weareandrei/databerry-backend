// The encryption module validates the key at import time.
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
process.env.FRONTEND_URL = 'http://app.test'

import {
  IntegrationReauthRequiredException,
  IntegrationUpstreamException,
} from '../../common/integration-errors'
/* eslint-disable @typescript-eslint/no-require-imports */
const { encryptForUser, decryptForUser, isEncrypted } =
  require('../../common/crypto/encryption') as typeof import('../../common/crypto/encryption')
const { GoogleAnalyticsOAuthService, grantedAnalytics } =
  require('./oauth') as typeof import('./oauth')
/* eslint-enable @typescript-eslint/no-require-imports */

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
const ANALYTICS = 'https://www.googleapis.com/auth/analytics.readonly'
const WEBMASTERS = 'https://www.googleapis.com/auth/webmasters.readonly'
const USER = 'user-1'

type Google = {
  token?: () => Response
  accounts?: () => Response
  properties?: () => Response
}

/** Google's token + Admin endpoints over a mocked `fetch`. */
function mockGoogle(g: Google) {
  const calls: string[] = []
  jest.spyOn(globalThis, 'fetch').mockImplementation((async (input: unknown) => {
    const url = String(input)
    calls.push(url)
    if (url.includes('oauth2.googleapis.com/token')) {
      return g.token?.() ?? json({ access_token: 'at', refresh_token: 'refresh-secret', expires_in: 3600, scope: `${ANALYTICS} ${WEBMASTERS}` })
    }
    if (url.includes('/accounts')) return g.accounts?.() ?? json({ accounts: [{ name: 'accounts/1' }] })
    if (url.includes('/properties')) return g.properties?.() ?? json({ properties: [] })
    throw new Error(`unexpected ${url}`)
  }) as never)
  return calls
}

function setup(opts: { stored?: { access_token: string; refresh_token: string; token_expiry: string }; reconnect?: string | null; currentProperty?: string | null } = {}) {
  let stored = opts.stored
  const health = {
    forget: jest.fn(),
    markOk: jest.fn().mockResolvedValue(undefined),
    markError: jest.fn().mockResolvedValue(undefined),
    markFailure: jest.fn().mockResolvedValue('needs_reauth'),
  }
  const gaRepository = {
    findOAuthStateByState: jest.fn().mockResolvedValue({ data: { state: 's', user_id: USER } }),
    deleteOAuthStateByState: jest.fn().mockResolvedValue({}),
    insert: jest.fn().mockResolvedValue({ error: null }),
    findPropertyId: jest.fn().mockResolvedValue({ data: { property_id: opts.currentProperty ?? null } }),
    findWithUserJoin: jest.fn(async () => ({
      data: stored ? { ...stored, connections: { user_id: USER } } : null,
      error: null,
    })),
    updateTokens: jest.fn(async (_id: string, row: { access_token: string; token_expiry: string }) => {
      stored = { ...stored!, ...row }
      return { error: null }
    }),
  }
  const connectionsRepository = {
    insert: jest.fn().mockResolvedValue({ data: { id: 'conn-new' }, error: null }),
    deleteById: jest.fn(),
  }
  const oauthContext = {
    reconnectTarget: jest.fn().mockResolvedValue(opts.reconnect ?? null),
    replaceCredentials: jest.fn().mockResolvedValue({ error: null }),
  }
  const service = new GoogleAnalyticsOAuthService(
    connectionsRepository as never,
    health as never,
    gaRepository as never,
    oauthContext as never,
  )
  const callback = async () => new URL(await service.handleOAuthCallback('code', 's', 'http://api.test/cb'))
  return {
    service,
    health,
    gaRepository,
    oauthContext,
    callback,
    setStored: (s: typeof stored) => (stored = s),
  }
}

const prop = (id: string) => ({ name: `properties/${id}`, displayName: `Site ${id}` })

afterEach(() => jest.restoreAllMocks())

describe('grantedAnalytics', () => {
  it('needs the Analytics scope; Search Console alone is not enough', () => {
    expect(grantedAnalytics(`${ANALYTICS} ${WEBMASTERS}`)).toBe(true)
    expect(grantedAnalytics(WEBMASTERS)).toBe(false)
    expect(grantedAnalytics(undefined)).toBe(true)
  })
})

describe('OAuth callback', () => {
  it('zero GA4 properties: connected, but flagged needs_setup and told so', async () => {
    mockGoogle({})
    const { callback, health, gaRepository } = setup()
    const url = await callback()
    expect(url.searchParams.get('google_analytics')).toBe('no-properties')
    expect(health.markError).toHaveBeenCalledWith('conn-new', 'needs_setup', expect.stringContaining('no GA4'))
    // Tokens are stored encrypted, never in the clear.
    const row = gaRepository.insert.mock.calls[0][0]
    expect(isEncrypted(row.access_token) && isEncrypted(row.refresh_token)).toBe(true)
    expect(decryptForUser(row.refresh_token, USER)).toBe('refresh-secret')
    expect(url.toString()).not.toContain('refresh-secret')
  })

  it('one property is picked by itself', async () => {
    mockGoogle({ properties: () => json({ properties: [prop('9')] }) })
    const { callback, health, gaRepository } = setup()
    const url = await callback()
    expect(url.searchParams.get('google_analytics')).toBe('connected')
    expect(gaRepository.insert.mock.calls[0][0]).toMatchObject({ property_id: '9' })
    expect(health.markOk).toHaveBeenCalledWith('conn-new')
  })

  it('several properties ask the user to choose', async () => {
    mockGoogle({ properties: () => json({ properties: [prop('1'), prop('2')] }) })
    const { callback, gaRepository } = setup()
    const url = await callback()
    expect(url.searchParams.get('google_analytics')).toBe('select-property')
    expect(gaRepository.insert.mock.calls[0][0]).toMatchObject({ property_id: null })
  })

  it('an Admin API failure is not reported as "no properties"', async () => {
    mockGoogle({ accounts: () => json({ error: { message: 'backend error' } }, 503) })
    const { callback, gaRepository } = setup()
    const url = await callback()
    expect(url.searchParams.get('reason')).toBe('account_resolve')
    expect(gaRepository.insert).not.toHaveBeenCalled()
  })

  it('an unticked Analytics permission is caught before anything is saved', async () => {
    mockGoogle({
      token: () => json({ access_token: 'at', refresh_token: 'rt', expires_in: 3600, scope: WEBMASTERS }),
    })
    const { callback, gaRepository } = setup()
    const url = await callback()
    expect(url.searchParams.get('reason')).toBe('missing_scope')
    expect(gaRepository.insert).not.toHaveBeenCalled()
  })

  it('a reconnect keeps the selected property when it is still visible', async () => {
    mockGoogle({ properties: () => json({ properties: [prop('1'), prop('2')] }) })
    const { callback, oauthContext } = setup({ reconnect: 'conn-old', currentProperty: '2' })
    const url = await callback()
    expect(url.searchParams.get('google_analytics')).toBe('connected')
    expect(oauthContext.replaceCredentials.mock.calls[0][2]).toMatchObject({ property_id: '2' })
  })

  it('a reconnect with a Google account that lost the property asks to choose again', async () => {
    mockGoogle({ properties: () => json({ properties: [prop('1'), prop('3')] }) })
    const { callback, oauthContext } = setup({ reconnect: 'conn-old', currentProperty: '2' })
    const url = await callback()
    expect(url.searchParams.get('google_analytics')).toBe('select-property')
    expect(oauthContext.replaceCredentials.mock.calls[0][2]).toMatchObject({ property_id: null })
  })
})

describe('ensureFreshToken', () => {
  const soon = () => new Date(Date.now() + 60_000).toISOString()
  const later = () => new Date(Date.now() + 3_600_000).toISOString()
  const stored = (expiry: string, refresh = 'rt-1') => ({
    access_token: encryptForUser('old-at', USER),
    refresh_token: encryptForUser(refresh, USER),
    token_expiry: expiry,
  })

  it('uses a token that is still fresh without calling Google', async () => {
    const calls = mockGoogle({})
    const { service } = setup({ stored: stored(later()) })
    await expect(service.ensureFreshToken('c')).resolves.toBe('old-at')
    expect(calls).toHaveLength(0)
  })

  it('refreshes an expiring token and stores the new one encrypted', async () => {
    mockGoogle({ token: () => json({ access_token: 'new-at', expires_in: 3599 }) })
    const { service, gaRepository } = setup({ stored: stored(soon()) })
    await expect(service.ensureFreshToken('c')).resolves.toBe('new-at')
    const row = gaRepository.updateTokens.mock.calls[0][1]
    expect(isEncrypted(row.access_token)).toBe(true)
    expect(decryptForUser(row.access_token, USER)).toBe('new-at')
  })

  it('two requests at once share one refresh', async () => {
    const calls = mockGoogle({ token: () => json({ access_token: 'new-at', expires_in: 3599 }) })
    const { service } = setup({ stored: stored(soon()) })
    const [a, b] = await Promise.all([service.ensureFreshToken('c'), service.ensureFreshToken('c')])
    expect([a, b]).toEqual(['new-at', 'new-at'])
    expect(calls.filter(u => u.includes('/token'))).toHaveLength(1)
  })

  it('a revoked / expired refresh token (invalid_grant) needs a reconnect', async () => {
    mockGoogle({ token: () => json({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }, 400) })
    const { service, health } = setup({ stored: stored(soon()) })
    const err = await service.ensureFreshToken('c').catch(e => e)
    expect(err).toBeInstanceOf(IntegrationReauthRequiredException)
    expect(JSON.stringify(err.getResponse())).not.toContain('rt-1')
    expect(health.markFailure).toHaveBeenCalledWith('c', err)
  })

  it('a rejected grant uses a token that a reconnect stored meanwhile', async () => {
    mockGoogle({ token: () => json({ error: 'invalid_grant' }, 400) })
    const ctx = setup({ stored: stored(soon(), 'rt-old') })
    ctx.gaRepository.findWithUserJoin
      .mockImplementationOnce(async () => ({
        data: { ...stored(soon(), 'rt-old'), connections: { user_id: USER } },
        error: null,
      }))
      .mockImplementationOnce(async () => ({
        data: { ...stored(later(), 'rt-new'), access_token: encryptForUser('fresh-at', USER), connections: { user_id: USER } },
        error: null,
      }))
    await expect(ctx.service.ensureFreshToken('c')).resolves.toBe('fresh-at')
  })

  it("Google's token endpoint being down is not a reconnect", async () => {
    mockGoogle({ token: () => json({ error: 'internal' }, 503) })
    const { service } = setup({ stored: stored(soon()) })
    await expect(service.ensureFreshToken('c')).rejects.toBeInstanceOf(IntegrationUpstreamException)
  })
})

describe('listPropertiesWithToken (property picker)', () => {
  it('a missing Analytics permission asks for a reconnect instead of showing an empty list', async () => {
    mockGoogle({ accounts: () => json({ error: { message: 'Request had insufficient authentication scopes.' } }, 403) })
    const { service } = setup()
    await expect(service.listPropertiesWithToken('t', { connectionId: 'c' })).rejects.toBeInstanceOf(
      IntegrationReauthRequiredException,
    )
  })

  it('an outage is a "try again" error', async () => {
    mockGoogle({ accounts: () => json({}, 500) })
    const { service } = setup()
    await expect(service.listPropertiesWithToken('t', { connectionId: 'c' })).rejects.toBeInstanceOf(
      IntegrationUpstreamException,
    )
  })
})
