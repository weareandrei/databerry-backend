import {
  addDaysToDateStr,
  dateStrInTz,
  isDateStr,
  localMidnightUtc,
  localTimeUtc,
  todayInTz,
  validTzOrUtc,
} from './tz'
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

describe('localMidnightUtc', () => {
  const iso = (d: string, tz: string) => localMidnightUtc(d, tz).toISOString()

  it('is midnight on whole-hour zones, either side of UTC', () => {
    expect(iso('2026-12-23', 'UTC')).toBe('2026-12-23T00:00:00.000Z')
    expect(iso('2026-12-23', 'Europe/Bucharest')).toBe('2026-12-22T22:00:00.000Z')
    expect(iso('2026-07-01', 'Europe/Bucharest')).toBe('2026-06-30T21:00:00.000Z')
    expect(iso('2026-12-23', 'America/New_York')).toBe('2026-12-23T05:00:00.000Z')
    expect(iso('2026-12-23', 'Pacific/Kiritimati')).toBe('2026-12-22T10:00:00.000Z') // UTC+14
    expect(iso('2026-12-23', 'Pacific/Pago_Pago')).toBe('2026-12-23T11:00:00.000Z') // UTC-11
  })

  it('keeps the minutes of :30 and :45 zones', () => {
    // Used to come out as 00:30 and 00:45 local.
    expect(iso('2026-12-23', 'Asia/Kolkata')).toBe('2026-12-22T18:30:00.000Z')
    expect(iso('2026-12-23', 'Asia/Kathmandu')).toBe('2026-12-22T18:15:00.000Z')
    expect(iso('2026-12-23', 'America/St_Johns')).toBe('2026-12-23T03:30:00.000Z')
    expect(iso('2026-04-05', 'Australia/Adelaide')).toBe('2026-04-04T13:30:00.000Z') // still +10:30 at midnight
  })

  it('is right on DST days east of UTC, where the clocks change after UTC midnight', () => {
    // Sydney: clocks go back at 3am on Apr 5, forward at 2am on Oct 4.
    expect(iso('2026-04-05', 'Australia/Sydney')).toBe('2026-04-04T13:00:00.000Z')
    expect(iso('2026-10-04', 'Australia/Sydney')).toBe('2026-10-03T14:00:00.000Z')
    expect(iso('2026-09-27', 'Pacific/Auckland')).toBe('2026-09-26T12:00:00.000Z')
  })

  it('is right on DST days in Europe and America', () => {
    expect(iso('2026-03-29', 'Europe/Bucharest')).toBe('2026-03-28T22:00:00.000Z')
    expect(iso('2026-10-25', 'Europe/Bucharest')).toBe('2026-10-24T21:00:00.000Z')
    expect(iso('2026-03-08', 'America/New_York')).toBe('2026-03-08T05:00:00.000Z')
    expect(iso('2026-11-01', 'America/New_York')).toBe('2026-11-01T04:00:00.000Z')
  })

  it('reads back as midnight of that day for every day of the year in many zones', () => {
    const zones = [
      'Europe/Bucharest', 'Europe/London', 'America/New_York', 'America/Los_Angeles',
      'America/Sao_Paulo', 'Australia/Sydney', 'Australia/Lord_Howe', 'Pacific/Auckland',
      'Asia/Kolkata', 'Asia/Tehran', 'Pacific/Chatham', 'Africa/Casablanca',
    ]
    for (const tz of zones) {
      for (let day = '2026-01-01'; day <= '2026-12-31'; day = addDaysToDateStr(day, 1)) {
        const t = localMidnightUtc(day, tz)
        const clock = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(t)
        // The tz rides along so a failure names the zone.
        expect({ tz, day: dateStrInTz(t, tz) }).toEqual({ tz, day })
        // A zone whose clocks skip midnight itself starts the day at 1am.
        expect({ tz, day, clock }).toEqual({ tz, day, clock: expect.stringMatching(/^0[01]:00$/) })
        // The moment before is still the day before.
        expect({ tz, before: dateStrInTz(new Date(t.getTime() - 1), tz) }).toEqual({
          tz,
          before: addDaysToDateStr(day, -1),
        })
      }
    }
  })
})

describe('localTimeUtc', () => {
  const iso = (d: string, h: number, tz: string) => localTimeUtc(d, h, tz).toISOString()

  it('starts an hour that happens twice at the first one', () => {
    // Bucharest goes back from 04:00 EEST to 03:00 EET on Oct 25.
    expect(iso('2026-10-25', 3, 'Europe/Bucharest')).toBe('2026-10-25T00:00:00.000Z')
    expect(iso('2026-10-25', 4, 'Europe/Bucharest')).toBe('2026-10-25T02:00:00.000Z')
    expect(iso('2026-11-01', 1, 'America/New_York')).toBe('2026-11-01T05:00:00.000Z')
    expect(iso('2026-11-01', 2, 'America/New_York')).toBe('2026-11-01T07:00:00.000Z')
  })

  it('gives an hour the clocks skip no length', () => {
    // Bucharest jumps from 03:00 to 04:00 on Mar 29.
    expect(iso('2026-03-29', 3, 'Europe/Bucharest')).toBe('2026-03-29T01:00:00.000Z')
    expect(iso('2026-03-29', 4, 'Europe/Bucharest')).toBe('2026-03-29T01:00:00.000Z')
    expect(iso('2026-03-08', 2, 'America/New_York')).toBe('2026-03-08T07:00:00.000Z')
    expect(iso('2026-03-08', 3, 'America/New_York')).toBe('2026-03-08T07:00:00.000Z')
  })
})
