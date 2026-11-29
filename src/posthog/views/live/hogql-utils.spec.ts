import {
  dateRangeValues,
  escapeDateLiteral,
  escapeStringLiteral,
  tzDateRangeCondition,
  tzWrappedTimestamp,
} from './hogql-utils'

describe('escapeStringLiteral', () => {
  it('escapes single quotes', () => {
    expect(escapeStringLiteral("O'Brien")).toBe("O\\'Brien")
  })

  it('escapes backslashes before quotes so a trailing \\ cannot close the literal', () => {
    // Input `\'` — the old quote-only escape produced `\\'`, i.e. an escaped
    // backslash followed by a live closing quote.
    expect(escapeStringLiteral("\\'")).toBe("\\\\\\'")
    expect(escapeStringLiteral('a\\')).toBe('a\\\\')
  })

  it('leaves ordinary event names alone', () => {
    expect(escapeStringLiteral('$pageview')).toBe('$pageview')
  })
})

describe('escapeDateLiteral', () => {
  it('accepts strict YYYY-MM-DD', () => {
    expect(escapeDateLiteral('2026-11-30')).toBe('2026-11-30')
  })

  it.each(["2026-11-30' OR 1=1 --", '2026-11-3', '30-11-2026', '', '2026-11-30T00:00'])(
    'rejects %p',
    bad => {
      expect(() => escapeDateLiteral(bad)).toThrow()
    },
  )
})

describe('dateRangeValues', () => {
  it('returns placeholder values for a valid range', () => {
    expect(dateRangeValues('2026-11-01', '2026-11-30')).toEqual({
      dateFrom: '2026-11-01',
      dateTo: '2026-11-30',
    })
  })

  it('refuses unbounded-looking ranges', () => {
    expect(() => dateRangeValues('2016-01-01', '2026-11-30')).toThrow(/too long/)
  })
})

describe('tzDateRangeCondition', () => {
  it('uses placeholders for the dates and a sanitized tz literal', () => {
    expect(tzDateRangeCondition('Europe/Bucharest')).toBe(
      "(toDate(toTimeZone(timestamp, 'Europe/Bucharest')) BETWEEN toDate({dateFrom}) AND toDate({dateTo}))",
    )
  })

  it('collapses injection attempts in the tz to UTC', () => {
    expect(tzWrappedTimestamp("UTC') OR 1=1 --")).toBe("toTimeZone(timestamp, 'UTC')")
  })
})
