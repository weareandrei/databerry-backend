import { addDaysToDateStr, isDateStr, todayInTz, validTzOrUtc } from './tz'
import { buildViewFetchContext } from './view-fetch-context'

describe('todayInTz', () => {
  // 2026-11-30 22:30 UTC
  const now = new Date(Date.UTC(2026, 10, 30, 22, 30))

  it('returns the local calendar date, not the UTC one', () => {
    expect(todayInTz('UTC', now)).toBe('2026-11-30')
    expect(todayInTz('Europe/Bucharest', now)).toBe('2026-12-01') // UTC+2
    expect(todayInTz('America/Los_Angeles', now)).toBe('2026-11-30')
    expect(todayInTz('Pacific/Kiritimati', new Date(Date.UTC(2026, 10, 30, 11)))).toBe('2026-12-01') // UTC+14
  })

  it('falls back to UTC for missing or unknown zones', () => {
    expect(todayInTz(undefined, now)).toBe('2026-11-30')
    expect(todayInTz('Foo/Bar', now)).toBe('2026-11-30')
    expect(todayInTz("UTC'; DROP", now)).toBe('2026-11-30')
  })
})

describe('validTzOrUtc', () => {
  it('keeps real IANA names and rejects the rest', () => {
    expect(validTzOrUtc('Europe/Bucharest')).toBe('Europe/Bucharest')
    expect(validTzOrUtc('Not/AZone')).toBe('UTC')
    expect(validTzOrUtc(null)).toBe('UTC')
  })
})

describe('addDaysToDateStr', () => {
  it('rolls over months and years', () => {
    expect(addDaysToDateStr('2026-12-31', 1)).toBe('2027-01-01')
    expect(addDaysToDateStr('2026-03-01', -1)).toBe('2026-02-28')
  })
})

describe('isDateStr', () => {
  it('accepts strict real dates only', () => {
    expect(isDateStr('2026-11-30')).toBe(true)
    expect(isDateStr('2026-02-30')).toBe(false)
    expect(isDateStr('2026-1-30')).toBe(false)
    expect(isDateStr("2026-11-30' OR 1=1")).toBe(false)
    expect(isDateStr(undefined)).toBe(false)
  })
})

describe('buildViewFetchContext', () => {
  it('rejects malformed dates', () => {
    expect(() => buildViewFetchContext("2026-11-30')--", undefined, 'UTC')).toThrow()
    expect(() => buildViewFetchContext('2026-11-01', 'tomorrow', 'UTC')).toThrow()
  })

  it('defaults to a single day', () => {
    const ctx = buildViewFetchContext('2026-11-01', undefined, 'Europe/Bucharest')
    expect(ctx).toEqual({ from: '2026-11-01', to: '2026-11-01', isSingleDay: true, tz: 'Europe/Bucharest' })
  })
})
