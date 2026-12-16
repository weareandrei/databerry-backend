import { mergeCampaigns, UNTAGGED_ADS_KEY } from './merge-campaigns'

const tag = (utm: string, gadId = '', paid = false) => ({ utm, gadId, paid })
const ads = [
  { id: '111', name: 'Car insurance Qatar', cost: 1000, clicks: 80 },
  { id: '222', name: 'Cheap car insurance', cost: 500, clicks: 60 },
]

describe('mergeCampaigns', () => {
  it('matches ad costs by campaign id, name spelled as a tag, and auto-tagged id', () => {
    const { campaigns } = mergeCampaigns({
      ads,
      visitors: [
        { ...tag('111', '', true), visitors: 50 },
        { ...tag('car-insurance_qatar'), visitors: 5 },
        { ...tag('whatever', '222', true), visitors: 40 },
      ],
      payments: [
        { payer: 'a@x.co', amount: 2000, signal: tag('111') },
        { payer: 'a@x.co', amount: 600, signal: tag('111') },
        { payer: 'b@x.co', amount: 1000, signal: tag('Car Insurance Qatar') },
        { payer: 'c@x.co', amount: 300, signal: tag('', '222') },
      ],
    })
    expect(campaigns).toEqual([
      {
        key: 'id:111',
        name: 'Car insurance Qatar',
        spend: 1000,
        clicks: 80,
        visitors: 55,
        customers: 2,
        revenue: 3600,
      },
      {
        key: 'id:222',
        name: 'Cheap car insurance',
        spend: 500,
        clicks: 60,
        visitors: 40,
        customers: 1,
        revenue: 300,
      },
    ])
  })

  it('leaves out tagged links that are not ads, and counts their money as no campaign', () => {
    const res = mergeCampaigns({
      ads: [],
      visitors: [
        { ...tag('toolradar'), visitors: 1 },
        { ...tag('product_page'), visitors: 1 },
      ],
      payments: [{ payer: 'a', amount: 20, signal: tag('toolradar') }],
    })
    expect(res.campaigns).toEqual([])
    expect(res.noCampaign).toEqual({ customers: 1, revenue: 20 })
  })

  it('gives ads we have no costs for a row with no spend', () => {
    const { campaigns } = mergeCampaigns({
      ads: [],
      visitors: [
        { ...tag('meta launch'), visitors: 2 },
        { ...tag('Meta_Launch', '', true), visitors: 9 },
      ],
      payments: [],
    })
    expect(campaigns).toHaveLength(1)
    expect(campaigns[0]).toMatchObject({ name: 'Meta_Launch', spend: null, visitors: 11 })
  })

  it('groups ad clicks that carry no campaign instead of guessing one', () => {
    const { campaigns } = mergeCampaigns({
      ads: [ads[0]],
      visitors: [{ ...tag('', '', true), visitors: 12 }],
      payments: [{ payer: 'a', amount: 10, signal: tag('', '', true) }],
    })
    expect(campaigns.find(c => c.key === UNTAGGED_ADS_KEY)).toMatchObject({
      visitors: 12,
      customers: 1,
      revenue: 10,
    })
    expect(campaigns[0]).toMatchObject({ key: 'id:111', visitors: 0, revenue: 0 })
  })

  it('keeps "no campaign" apart from "not found in PostHog", losing no money', () => {
    const payments = [
      { payer: 'a', amount: 0.1, signal: tag('111') },
      { payer: 'b', amount: 0.2, signal: tag('') },
      { payer: 'c', amount: 0.3, signal: null },
      { payer: 'd', amount: 0.4, signal: null },
    ]
    const res = mergeCampaigns({ ads, visitors: [], payments })
    expect(res.noCampaign).toEqual({ customers: 1, revenue: 0.2 })
    expect(res.unlinked).toEqual({ customers: 2, revenue: 0.7 })
    const total =
      res.campaigns.reduce((s, c) => s + (c.revenue ?? 0), 0) +
      res.noCampaign.revenue +
      res.unlinked.revenue
    expect(total).toBeCloseTo(1)
  })

  it('reports unavailable sides as null, not zero', () => {
    const { campaigns } = mergeCampaigns({ ads, visitors: null, payments: null })
    expect(campaigns[0]).toMatchObject({ visitors: null, customers: null, revenue: null })
  })

  it('does not treat GA placeholders as campaigns', () => {
    const { campaigns } = mergeCampaigns({
      ads: [{ id: '(not set)', name: '(not set)', cost: 5, clicks: 1 }],
      visitors: [{ ...tag('(not set)', '(not set)'), visitors: 3 }],
      payments: null,
    })
    expect(campaigns).toHaveLength(1)
    expect(campaigns[0]).toMatchObject({ key: UNTAGGED_ADS_KEY, spend: 5, visitors: 0 })
  })
})
