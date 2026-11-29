import { pickPrimaryCurrency, splitByCurrency } from './currency'

describe('pickPrimaryCurrency', () => {
  it('prefers the account default currency', () => {
    expect(pickPrimaryCurrency([{ currency: 'eur', amount: 100 }], 'USD')).toBe('usd')
  })

  it('falls back to the most frequent currency, then the larger total', () => {
    expect(
      pickPrimaryCurrency(
        [
          { currency: 'eur', amount: 1 },
          { currency: 'eur', amount: 1 },
          { currency: 'usd', amount: 1000 },
        ],
        null,
      ),
    ).toBe('eur')
    expect(
      pickPrimaryCurrency(
        [
          { currency: 'eur', amount: 1 },
          { currency: 'usd', amount: 5 },
        ],
        null,
      ),
    ).toBe('usd')
  })

  it('returns null with no rows and no default', () => {
    expect(pickPrimaryCurrency([], null)).toBeNull()
  })
})

describe('splitByCurrency', () => {
  it('keeps the primary currency and summarises the rest', () => {
    const rows = [
      { currency: 'usd', amount: 100 },
      { currency: 'EUR', amount: 50 },
      { currency: 'eur', amount: 25 },
      { currency: 'usd', amount: 1 },
    ]
    const { kept, excluded } = splitByCurrency(rows, 'usd')
    expect(kept.map(r => r.amount)).toEqual([100, 1])
    expect(excluded).toEqual([{ currency: 'eur', amount: 75, count: 2 }])
  })

  it('keeps everything when the primary currency is unknown', () => {
    const rows = [{ currency: 'usd', amount: 1 }]
    expect(splitByCurrency(rows, null).kept).toBe(rows)
  })
})
