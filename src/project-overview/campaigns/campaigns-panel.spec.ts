// Importing the credentials helpers validates the key at import time.
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

import { IntegrationReauthRequiredException } from '../../common/integration-errors'
import { decodeUrlValue, isPaidMedium } from '../../posthog/views/live/campaigns'
import { minorUnits } from '../../stripe/views/currency'
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { fetchCampaignsPanel } =
  require('./campaigns-panel') as typeof import('./campaigns-panel')

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
const gaRow = (dims: string[], metrics: string[]) => ({
  dimensionValues: dims.map(value => ({ value })),
  metricValues: metrics.map(value => ({ value })),
})

/** GA + PostHog over a mocked `fetch`, Stripe over a fake repository. */
function setup(opts: {
  ga?: boolean
  posthog?: boolean
  stripe?: boolean
  gaResponse?: () => Response
  gaToken?: jest.Mock
  /** GA Admin's Google Ads links for the property (null = Admin API fails). */
  adsLinked?: boolean | null
  /** PostHog knows none of the payers. */
  noPersons?: boolean
}) {
  const health = {
    markOk: jest.fn().mockResolvedValue(undefined),
    markFailure: jest.fn(async (_id: string, err: unknown) =>
      err instanceof IntegrationReauthRequiredException ? 'needs_reauth' : 'error',
    ),
  }
  const requests: { url: string; body: Record<string, any> }[] = []
  jest.spyOn(globalThis, 'fetch').mockImplementation((async (
    input: unknown,
    init?: RequestInit,
  ) => {
    const url = String(input)
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, any>
    requests.push({ url, body })
    if (url.includes('analyticsadmin')) {
      if (opts.adsLinked === null) return json({ error: {} }, 500)
      return json(opts.adsLinked ? { googleAdsLinks: [{ name: 'properties/p1/googleAdsLinks/1' }] } : {})
    }
    if (url.includes('analyticsdata')) {
      if (opts.gaResponse) return opts.gaResponse()
      const metric = body.metrics[0].name
      return json(
        metric === 'advertiserAdCost'
          ? {
              rows: [
                gaRow(['111', 'Car insurance Qatar'], ['1000', '80']),
                gaRow(['(not set)', '(direct)'], ['0', '0']),
              ],
              metadata: { currencyCode: body.currencyCode ?? 'USD' },
            }
          : {
              rows: [
                gaRow(['111', 'Car insurance Qatar', 'cpc'], ['44']),
                gaRow(['9', 'toolradar', 'referral'], ['1']),
              ],
            },
      )
    }
    return json({
      results: body.query.query.includes('FROM persons')
        ? opts.noPersons
          ? []
          : [
            ['paid@x.co', '', '', 0], // older duplicate that knows nothing
            ['paid@x.co', '111', '', 1],
            ['organic@x.co', '', '', 0],
          ]
        : [['111', '', 1, 50]],
    })
  }) as never)

  const charge = (amount: number, customer_id: string | null) => ({
    amount,
    customer_id,
    created: '2026-12-01T10:00:00Z',
    currency: 'qar',
  })
  const deps = {
    logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    health,
    gaOAuthService: {
      ensureFreshToken: opts.gaToken ?? jest.fn().mockResolvedValue('t'),
      getPropertyId: jest.fn().mockResolvedValue('p1'),
    },
    posthogCredentialsService: {
      getCredentials: jest
        .fn()
        .mockResolvedValue({ apiKey: 'k', projectId: '1', host: 'https://us.posthog.com' }),
    },
    connectionsRepository: {
      findTypeByConnectionId: async () => ({ data: { type: 'stripe' } }),
      findStripeAccountId: async () => ({ data: { stripe_account_id: 'acct_1' } }),
      findTrackedProductIds: async () => ({ data: { tracked_product_ids: [] }, error: null }),
    },
    stripeRepository: {
      findSucceededChargesInRange: async () => ({
        data: [
          charge(360000, 'cus_paid'),
          charge(5000, 'cus_organic'),
          charge(7000, 'cus_stranger'),
          charge(100, null),
        ],
        error: null,
      }),
      findAccountDefaultCurrency: async () => ({ data: { default_currency: 'qar' }, error: null }),
      findCustomersByIds: async () => ({
        data: [
          { id: 'cus_paid', email: ' Paid@X.co' },
          { id: 'cus_organic', email: 'organic@x.co' },
          { id: 'cus_stranger', email: 'stranger@x.co' },
        ],
        error: null,
      }),
    },
    scope: {
      resolveProjectConnections: async (_u: string, _p: string, purpose: string) =>
        purpose === 'revenue'
          ? opts.stripe
            ? [{ id: 'st', type: 'stripe' }]
            : []
          : [
              ...(opts.ga ? [{ id: 'ga', type: 'google_analytics' }] : []),
              ...(opts.posthog ? [{ id: 'ph', type: 'posthog' }] : []),
            ],
    },
  }
  const run = () =>
    fetchCampaignsPanel(deps as never, 'u', 'p', '2026-12-01', '2026-12-07', 'Asia/Qatar')
  return { run, health, requests }
}

afterEach(() => jest.restoreAllMocks())

describe('fetchCampaignsPanel', () => {
  it('joins spend, visitors and revenue, in one currency', async () => {
    const { run, requests } = setup({ ga: true, posthog: true, stripe: true })
    const res = await run()
    expect(res.campaigns).toEqual([
      {
        key: 'id:111',
        name: 'Car insurance Qatar',
        spend: 1000,
        clicks: 80,
        visitors: 50,
        customers: 1,
        revenue: 3600,
      },
    ])
    expect(res.totals).toEqual({ spend: 1000, revenue: 3600, adRevenue: 3600 })
    expect(res.noCampaign).toEqual({ customers: 1, revenue: 50 })
    expect(res.unlinked).toEqual({ customers: 2, revenue: 71 })
    expect(res).toMatchObject({ spendCurrency: 'QAR', revenueCurrency: 'QAR' })
    expect(requests.find(r => r.url.includes('analyticsdata'))?.body.currencyCode).toBe('QAR')
    // Emails travel as a typed value, never inside the query text.
    const persons = requests.find(r => r.body.query?.query?.includes('FROM persons'))
    expect(persons?.body.query.query).not.toContain('@')
    expect(persons?.body.query.values.emails).toContain('paid@x.co')
  })

  it('still shows spend and visitors from GA alone', async () => {
    const res = await setup({ ga: true }).run()
    expect(res.campaigns).toHaveLength(1)
    expect(res.campaigns[0]).toMatchObject({ spend: 1000, visitors: 44, revenue: null })
    expect(res.sources.visitors).toMatchObject({ provider: 'google_analytics', status: 'ok' })
    expect(res.sources.revenue.status).toBe('not_connected')
  })

  it('a failed cost report leaves the rest and does not flag the GA connection', async () => {
    const { run, health } = setup({
      ga: true,
      posthog: true,
      stripe: true,
      gaResponse: () => json({ error: 'incompatible' }, 400),
    })
    const res = await run()
    expect(res.sources.spend).toEqual({ connectionId: 'ga', status: 'error' })
    expect(res.campaigns[0]).toMatchObject({ spend: null, visitors: 50, revenue: 3600 })
    expect(health.markFailure).not.toHaveBeenCalled()
  })

  it('a dead Google sign-in asks for a reconnect', async () => {
    const { run, health } = setup({
      ga: true,
      posthog: true,
      gaToken: jest
        .fn()
        .mockRejectedValue(new IntegrationReauthRequiredException('google_analytics', 'ga', 'x')),
    })
    expect((await run()).sources.spend.status).toBe('needs_reauth')
    expect(health.markFailure).toHaveBeenCalledWith('ga', expect.anything())
  })

  it('says when the Google user may not see costs', async () => {
    const { run } = setup({
      ga: true,
      posthog: true,
      gaResponse: () =>
        json({
          rows: [],
          metadata: {
            schemaRestrictionResponse: {
              activeMetricRestrictions: [{ restrictedMetricTypes: ['COST_DATA'] }],
            },
          },
        }),
    })
    expect((await run()).sources.spend.status).toBe('restricted')
  })

  it('answers with nothing connected', async () => {
    const res = await setup({}).run()
    expect(res.campaigns).toEqual([])
    expect(res.sources.visitors).toMatchObject({ provider: null, status: 'not_connected' })
  })
})

describe('fetchCampaignsPanel: missing cost or revenue data', () => {
  const noCosts = () => json({ rows: [gaRow(['(not set)', '(direct)'], ['0', '0'])], metadata: { currencyCode: 'QAR' } })

  it('no Google Ads link: spend is "no data", not 0', async () => {
    const { run } = setup({ ga: true, posthog: true, stripe: true, gaResponse: noCosts, adsLinked: false })
    const res = await run()
    expect(res.sources.spend).toEqual({ connectionId: 'ga', status: 'no_ads_link' })
    expect(res.totals.spend).toBeNull()
    expect(res.campaigns.every(c => c.spend === null)).toBe(true)
  })

  it('linked to Google Ads but nothing spent in the range: a real 0', async () => {
    const { run } = setup({ ga: true, posthog: true, stripe: true, gaResponse: noCosts, adsLinked: true })
    const res = await run()
    expect(res.sources.spend.status).toBe('ok')
    expect(res.totals.spend).toBe(0)
  })

  it("can't tell whether Ads is linked: shows what GA said", async () => {
    const { run } = setup({ ga: true, posthog: true, gaResponse: noCosts, adsLinked: null })
    expect((await run()).sources.spend.status).toBe('ok')
  })

  it('no payer found in PostHog: revenue is unknown, not 0 per campaign', async () => {
    const { run } = setup({ ga: true, posthog: true, stripe: true, noPersons: true })
    const res = await run()
    expect(res.sources.revenue).toEqual({ connectionId: 'ph', status: 'unmatched' })
    expect(res.totals.revenue).toBeNull()
    // Spend still shows; revenue stays empty so no "ads lose money" can be drawn.
    expect(res.campaigns[0]).toMatchObject({ spend: 1000, revenue: null })
  })

  it('hundreds of campaigns: totals cover all, the widget gets the top 200', async () => {
    const many = Array.from({ length: 450 }, (_, i) => gaRow([String(1000 + i), `Campaign ${i}`], [String(i + 1), '1']))
    const { run } = setup({
      ga: true,
      gaResponse: () => json({ rows: many, metadata: { currencyCode: 'USD' } }),
    })
    const res = await run()
    expect(res.campaigns).toHaveLength(200)
    expect(res.campaigns[0].spend).toBe(450)
    expect(res.totals.spend).toBe((450 * 451) / 2)
  })
})

describe('helpers', () => {
  it('decodes URL values the way PostHog does', () => {
    expect(decodeUrlValue('spring+sale%20%26co')).toBe('spring sale &co')
    expect(decodeUrlValue('100%')).toBe('100%')
    expect(decodeUrlValue(null)).toBe('')
  })
  it('knows which link mediums are ads', () => {
    expect(['cpc', 'CPC', 'paid_social', 'ad'].every(isPaidMedium)).toBe(true)
    expect(['', 'referral', 'email', 'directory', 'social'].some(isPaidMedium)).toBe(false)
  })
  it('knows currencies without two decimals', () => {
    expect([minorUnits('qar'), minorUnits('jpy'), minorUnits('kwd'), minorUnits(null)]).toEqual([
      100, 1, 1000, 100,
    ])
  })
})
