import { BadRequestException } from '@nestjs/common'
import { buildViewFetchContext, MAX_VIEW_RANGE_DAYS } from './view-fetch-context'

describe('buildViewFetchContext — range checks', () => {
  it('accepts a single day and a normal range', () => {
    expect(buildViewFetchContext('2026-12-01', '2026-12-01', 'UTC')).toMatchObject({ isSingleDay: true })
    expect(buildViewFetchContext('2026-11-01', '2026-11-30', 'Europe/London')).toMatchObject({
      from: '2026-11-01',
      to: '2026-11-30',
      isSingleDay: false,
      tz: 'Europe/London',
    })
  })

  it('rejects a reversed range with a 400 instead of an empty widget', () => {
    expect(() => buildViewFetchContext('2026-12-10', '2026-12-01', 'UTC')).toThrow(BadRequestException)
  })

  it(`allows exactly ${MAX_VIEW_RANGE_DAYS} days and refuses one more`, () => {
    // 2024-01-01 → 2025-12-31 is 731 days (2024 is a leap year).
    expect(() => buildViewFetchContext('2024-01-01', '2025-12-31', 'UTC')).not.toThrow()
    expect(() => buildViewFetchContext('2024-01-01', '2026-01-01', 'UTC')).toThrow(/731 days/)
    expect(() => buildViewFetchContext('1900-01-01', '2026-12-31', 'UTC')).toThrow(BadRequestException)
  })

  it('leaves a lone dateTo alone, even before today (retention)', () => {
    expect(buildViewFetchContext(undefined, '2020-01-01', 'UTC').to).toBe('2020-01-01')
  })

  it('falls back to UTC for a junk timezone', () => {
    expect(buildViewFetchContext('2026-12-01', '2026-12-02', 'Not/AZone').tz).toBe('UTC')
  })
})
