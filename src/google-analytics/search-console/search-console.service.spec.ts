// The service imports the encryption module, which validates the key at import time.
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { hiddenPart } =
  require('./search-console.service') as typeof import('./search-console.service')

describe('hiddenPart', () => {
  it('is what the totals count beyond the named searches', () => {
    const rows = [
      { clicks: 1, impressions: 20 },
      { clicks: 0, impressions: 35 },
    ]
    expect(hiddenPart({ clicks: 3, impressions: 70 }, rows)).toEqual({ clicks: 2, impressions: 15 })
  })
  it('never goes negative', () => {
    expect(hiddenPart({ clicks: 0, impressions: 5 }, [{ clicks: 1, impressions: 9 }])).toEqual({
      clicks: 0,
      impressions: 0,
    })
  })
})

import {
  IntegrationReauthRequiredException,
  IntegrationUpstreamException,
} from '../../common/integration-errors'
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { SearchConsoleService } =
  require('./search-console.service') as typeof import('./search-console.service')

const scJson = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

/** Search Console over a mocked `fetch`: `sites` answers /sites, `query` the reports. */
function scSetup(opts: {
  sites?: () => Response
  query?: () => Response
  website?: string | null
  noGoogle?: boolean
  token?: jest.Mock
}) {
  jest.spyOn(globalThis, 'fetch').mockImplementation((async (input: unknown) => {
    const url = String(input)
    if (url.endsWith('/sites')) {
      return (
        opts.sites?.() ??
        scJson({ siteEntry: [{ siteUrl: 'sc-domain:shop.com', permissionLevel: 'siteOwner' }] })
      )
    }
    return opts.query?.() ?? scJson({})
  }) as never)
  const service = new SearchConsoleService(
    {
      resolveProjectConnections: async () =>
        opts.noGoogle ? [] : [{ id: 'ga', type: 'google_analytics', project_id: 'p' }],
    } as never,
    {
      findWebsiteUrl: async () => ({
        data: { website_url: opts.website === undefined ? 'https://www.shop.com' : opts.website },
      }),
    } as never,
    { ensureFreshToken: opts.token ?? jest.fn().mockResolvedValue('t') } as never,
  )
  return () => service.topSearches('u', 'p', '2026-12-01', '2026-12-07', 50)
}

describe('SearchConsoleService.topSearches', () => {
  afterEach(() => jest.restoreAllMocks())

  it('no Google connection', async () => {
    expect((await scSetup({ noGoogle: true })()).status).toBe('no_google')
  })

  it('site not verified in Search Console', async () => {
    const res = await scSetup({
      sites: () =>
        scJson({ siteEntry: [{ siteUrl: 'sc-domain:shop.com', permissionLevel: 'siteUnverifiedUser' }] }),
    })()
    expect(res).toMatchObject({ status: 'no_site', websiteHost: 'www.shop.com' })
  })

  it('Google account with no Search Console sites at all', async () => {
    expect((await scSetup({ sites: () => scJson({}) })()).status).toBe('no_site')
  })

  it('a new site with no data yet is ok with zero totals (not an error)', async () => {
    const res = await scSetup({})()
    expect(res).toMatchObject({
      status: 'ok',
      siteUrl: 'sc-domain:shop.com',
      rows: [],
      totals: { clicks: 0, impressions: 0, position: null, incompleteFrom: null },
      hidden: { clicks: 0, impressions: 0 },
    })
  })

  it('a URL-prefix property on the www host matches the project site', async () => {
    const res = await scSetup({
      sites: () =>
        scJson({ siteEntry: [{ siteUrl: 'https://shop.com/', permissionLevel: 'siteFullUser' }] }),
    })()
    expect(res.siteUrl).toBe('https://shop.com/')
  })

  it('connected before Search Console was asked for → needs_permission', async () => {
    const res = await scSetup({
      sites: () => scJson({ error: { message: 'Request had insufficient authentication scopes.' } }, 403),
    })()
    expect(res.status).toBe('needs_permission')
  })

  it('access revoked in the Google account (401) → needs_reauth, not a 500', async () => {
    const res = await scSetup({ sites: () => scJson({ error: { message: 'Invalid Credentials' } }, 401) })()
    expect(res.status).toBe('needs_reauth')
  })

  it('dead refresh token → needs_reauth', async () => {
    const res = await scSetup({
      token: jest.fn().mockRejectedValue(new IntegrationReauthRequiredException('google_analytics', 'ga')),
    })()
    expect(res.status).toBe('needs_reauth')
  })

  it('removed from the Search Console property (403) → no_site', async () => {
    const res = await scSetup({
      query: () => scJson({ error: { message: "User does not have sufficient permission for site 'sc-domain:shop.com'." } }, 403),
    })()
    expect(res.status).toBe('no_site')
  })

  it('Search Console API off in our Cloud project → api_disabled', async () => {
    const res = await scSetup({
      sites: () =>
        scJson({ error: { message: 'Google Search Console API has not been used in project 1 before or it is disabled.' } }, 403),
    })()
    expect(res.status).toBe('api_disabled')
  })

  it('quota exceeded is a 502 "try later", not a bare 500', async () => {
    const err = await scSetup({ query: () => scJson({ error: { message: 'Quota exceeded' } }, 429) })().catch(e => e)
    expect(err).toBeInstanceOf(IntegrationUpstreamException)
    expect(JSON.stringify(err.getResponse())).toContain('quota')
  })
})
