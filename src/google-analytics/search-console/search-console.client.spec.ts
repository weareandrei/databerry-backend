import { querySearches, querySearchTotals } from './search-console.client'

const row = (key: string, clicks: number, impressions: number, position = 10) => ({
  keys: [key],
  clicks,
  impressions,
  ctr: 0,
  position,
})

function respond(body: unknown) {
  return jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(new Response(JSON.stringify(body), { status: 200 }))
}

afterEach(() => jest.restoreAllMocks())

describe('querySearches', () => {
  it('lists the most shown searches first, then the better position', async () => {
    respond({
      rows: [
        row('clicked once', 1, 2),
        row('amplitude vs apty', 0, 1),
        row('databerries', 0, 20, 30),
        row('databerry', 0, 20, 4),
      ],
    })
    const { rows, complete } = await querySearches(
      't',
      'sc-domain:x.co',
      '2026-12-01',
      '2026-12-16',
    )
    expect(rows.map(r => r.query)).toEqual([
      'databerry',
      'databerries',
      'clicked once',
      'amplitude vs apty',
    ])
    expect(complete).toBe(true)
  })
})

describe('querySearchTotals', () => {
  it('sums the days, weights the position and reports the unfinished day', async () => {
    const fetch = respond({
      rows: [row('2026-12-14', 2, 30, 10), row('2026-12-15', 1, 10, 50)],
      metadata: { first_incomplete_date: '2026-12-15' },
    })
    await expect(
      querySearchTotals('t', 'sc-domain:x.co', '2026-12-01', '2026-12-16'),
    ).resolves.toEqual({ clicks: 3, impressions: 40, position: 20, incompleteFrom: '2026-12-15' })
    const body = JSON.parse(String(fetch.mock.calls[0][1]?.body)) as Record<string, unknown>
    expect(body).toMatchObject({ dimensions: ['date'], dataState: 'all' })
  })

  it('has no position when the site was never shown', async () => {
    respond({})
    await expect(
      querySearchTotals('t', 'sc-domain:x.co', '2026-12-01', '2026-12-16'),
    ).resolves.toEqual({ clicks: 0, impressions: 0, position: null, incompleteFrom: null })
  })
})
