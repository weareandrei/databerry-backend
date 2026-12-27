import { GoogleAnalyticsAdminClient, GoogleAnalyticsAdminError } from './google-analytics-admin.client'

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

/** Routes the Admin API by URL; `handler` gets the parsed URL. */
function mockAdmin(handler: (url: URL) => Response) {
  const calls: URL[] = []
  jest.spyOn(globalThis, 'fetch').mockImplementation((async (input: unknown) => {
    const url = new URL(String(input))
    calls.push(url)
    return handler(url)
  }) as never)
  return calls
}

const prop = (id: string, displayName = `Site ${id}`) => ({
  name: `properties/${id}`,
  displayName,
})

afterEach(() => jest.restoreAllMocks())

describe('GoogleAnalyticsAdminClient.listProperties', () => {
  it('has nothing for a Google account with no GA accounts', async () => {
    mockAdmin(() => json({}))
    await expect(new GoogleAnalyticsAdminClient('t').listProperties()).resolves.toEqual([])
  })

  it('has nothing for an account that only ever had Universal Analytics', async () => {
    // The v1beta Admin API lists GA4 properties only.
    mockAdmin(url => (url.pathname.endsWith('/accounts') ? json({ accounts: [{ name: 'accounts/1' }] }) : json({})))
    await expect(new GoogleAnalyticsAdminClient('t').listProperties()).resolves.toEqual([])
  })

  it('lists one property', async () => {
    mockAdmin(url =>
      url.pathname.endsWith('/accounts')
        ? json({ accounts: [{ name: 'accounts/1' }] })
        : json({ properties: [prop('123', 'Shop')] }),
    )
    await expect(new GoogleAnalyticsAdminClient('t').listProperties()).resolves.toEqual([
      { id: '123', name: 'properties/123', displayName: 'Shop' },
    ])
  })

  it('pages through many accounts and many properties (agency scale)', async () => {
    const accounts = Array.from({ length: 450 }, (_, i) => ({ name: `accounts/${i}` }))
    const calls = mockAdmin(url => {
      const token = Number(url.searchParams.get('pageToken') ?? 0)
      const size = Number(url.searchParams.get('pageSize'))
      if (url.pathname.endsWith('/accounts')) {
        const page = accounts.slice(token, token + size)
        const next = token + size < accounts.length ? String(token + size) : undefined
        return json({ accounts: page, ...(next ? { nextPageToken: next } : {}) })
      }
      // Account 0 has 250 properties (two pages); the rest one each.
      const account = url.searchParams.get('filter')!.split('/').pop()!
      if (account === '0') {
        const all = Array.from({ length: 250 }, (_, i) => prop(`0${i}`))
        const page = all.slice(token, token + size)
        return json({
          properties: page,
          ...(token + size < all.length ? { nextPageToken: String(token + size) } : {}),
        })
      }
      return json({ properties: [prop(`a${account}`)] })
    })
    const props = await new GoogleAnalyticsAdminClient('t').listProperties()
    expect(props).toHaveLength(250 + 449)
    expect(new Set(props.map(p => p.id)).size).toBe(props.length)
    // 3 account pages + 2 pages for account 0 + 449 others.
    expect(calls).toHaveLength(3 + 2 + 449)
    expect(calls[0].searchParams.get('pageSize')).toBe('200')
  })

  it('skips one account whose properties fail and keeps the rest', async () => {
    mockAdmin(url => {
      if (url.pathname.endsWith('/accounts')) {
        return json({ accounts: [{ name: 'accounts/1' }, { name: 'accounts/2' }] })
      }
      return url.searchParams.get('filter')!.endsWith('/1')
        ? json({ error: { message: 'boom' } }, 500)
        : json({ properties: [prop('2')] })
    })
    const props = await new GoogleAnalyticsAdminClient('t').listProperties()
    expect(props.map(p => p.id)).toEqual(['2'])
  })

  it('throws (not []) when the accounts cannot be listed', async () => {
    mockAdmin(() => json({ error: { message: 'Request had insufficient authentication scopes.' } }, 403))
    const err = await new GoogleAnalyticsAdminClient('t').listProperties().catch(e => e)
    expect(err).toBeInstanceOf(GoogleAnalyticsAdminError)
    expect(err.missingScope).toBe(true)
  })

  it('knows a disabled Admin API from a missing permission', async () => {
    mockAdmin(() => json({ error: { status: 'PERMISSION_DENIED', details: [{ reason: 'SERVICE_DISABLED' }] } }, 403))
    const err = await new GoogleAnalyticsAdminClient('t').listProperties().catch(e => e)
    expect(err.serviceDisabled).toBe(true)
    expect(err.missingScope).toBe(false)
  })

  it('throws on a network failure', async () => {
    jest.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed'))
    await expect(new GoogleAnalyticsAdminClient('t').listProperties()).rejects.toThrow('fetch failed')
  })
})

describe('GoogleAnalyticsAdminClient.hasGoogleAdsLink', () => {
  it('is true with a link, false without, null when Google would not say', async () => {
    const client = new GoogleAnalyticsAdminClient('t')
    mockAdmin(() => json({ googleAdsLinks: [{ name: 'properties/1/googleAdsLinks/9' }] }))
    await expect(client.hasGoogleAdsLink('1')).resolves.toBe(true)
    jest.restoreAllMocks()
    mockAdmin(() => json({}))
    await expect(client.hasGoogleAdsLink('1')).resolves.toBe(false)
    jest.restoreAllMocks()
    mockAdmin(() => json({ error: {} }, 403))
    await expect(client.hasGoogleAdsLink('1')).resolves.toBeNull()
  })
})
