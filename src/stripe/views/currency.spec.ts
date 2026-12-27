import { minorUnits, pickPrimaryCurrency, splitByCurrency } from './currency'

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

describe('minorUnits', () => {
  it("uses Stripe's decimals: 2 by default, 0 for JPY / KRW, 3 for KWD", () => {
    expect(minorUnits('usd')).toBe(100)
    expect(minorUnits('EUR')).toBe(100)
    expect(minorUnits('jpy')).toBe(1)
    expect(minorUnits('krw')).toBe(1)
    expect(minorUnits('vnd')).toBe(1)
    expect(minorUnits('kwd')).toBe(1000)
  })

  it('follows Stripe where it differs from ISO: ISK amounts are sent ×100', () => {
    expect(minorUnits('isk')).toBe(100)
  })

  it('defaults to 100 when the currency is unknown', () => {
    expect(minorUnits(null)).toBe(100)
    expect(minorUnits('')).toBe(100)
  })
})
