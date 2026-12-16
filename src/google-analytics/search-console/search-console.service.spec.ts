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
