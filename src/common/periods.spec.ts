import { buildPeriodBuckets, comparisonPeriod, daysInPeriod, periodsBetween, previousPeriod } from './periods'

const at = (iso: string) => new Date(iso)
const grid = (...args: Parameters<typeof buildPeriodBuckets>) =>
  buildPeriodBuckets(...args).map(b => `${b.label} ${b.from}..${b.to}${b.partial ? ' *' : ''}`)

describe('buildPeriodBuckets', () => {
  it('names days by weekday up to a week, by date after that', () => {
    const week = buildPeriodBuckets('day', { from: '2026-03-30', to: '2026-04-05' }, 'UTC')
    expect(week.map(b => b.label)).toEqual(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'])
    expect(week[0]).toEqual({ from: '2026-03-30', to: '2026-03-30', label: 'Mon', partial: false, future: false })

    const longer = buildPeriodBuckets('day', { from: '2026-03-30', to: '2026-04-06' }, 'UTC')
    expect(longer.map(b => b.label).slice(0, 3)).toEqual(['Mar 30', 'Mar 31', 'Apr 1'])
  })

  it('counts weeks back from the last day, so only the first is short', () => {
    expect(grid('week', { from: '2026-03-20', to: '2026-04-05' }, 'UTC')).toEqual([
      'Mar 20–22 2026-03-20..2026-03-22',
      'Mar 23–29 2026-03-23..2026-03-29',
      'Mar 30–Apr 5 2026-03-30..2026-04-05',
    ])
  })

  it('names a one-day first week by its date', () => {
    expect(grid('week', { from: '2026-03-29', to: '2026-04-05' }, 'UTC')[0]).toBe(
      'Mar 29 2026-03-29..2026-03-29',
    )
  })

  it('cuts calendar months to the range and marks the running one', () => {
    const now = at('2026-04-08T12:00:00Z')
    expect(grid('month', { from: '2026-02-10', to: '2026-04-08' }, 'UTC', now)).toEqual([
      'Feb 2026-02-10..2026-02-28',
      'Mar 2026-03-01..2026-03-31',
      'Apr 2026-04-01..2026-04-08 *',
    ])
  })

  it('is partial when today is in it and it goes on', () => {
    const range = { from: '2026-04-01', to: '2026-04-08' }
    expect(buildPeriodBuckets('month', range, 'UTC', at('2026-04-20T12:00:00Z'))[0].partial).toBe(false)
    expect(
      buildPeriodBuckets('month', { from: '2026-04-01', to: '2026-04-30' }, 'UTC', at('2026-04-30T12:00:00Z'))[0].partial,
    ).toBe(false)
    // A week counted back from today is a whole one.
    expect(buildPeriodBuckets('week', range, 'UTC', at('2026-04-08T12:00:00Z'))[1].partial).toBe(false)
    // Today itself isn't over.
    expect(buildPeriodBuckets('day', range, 'UTC', at('2026-04-08T12:00:00Z'))[7].partial).toBe(true)
    // A whole month asked for part-way through.
    expect(
      buildPeriodBuckets('month', { from: '2026-04-01', to: '2026-04-30' }, 'UTC', at('2026-04-10T12:00:00Z'))[0].partial,
    ).toBe(true)
  })

  it('marks the columns after today as future', () => {
    const week = buildPeriodBuckets('day', { from: '2026-04-06', to: '2026-04-12' }, 'UTC', at('2026-04-08T12:00:00Z'))
    expect(week.map(b => b.future)).toEqual([false, false, false, true, true, true, true])
    expect(week.map(b => b.partial)).toEqual([false, false, true, false, false, false, false])
  })

  it("takes today from the user's timezone", () => {
    const range = { from: '2026-04-01', to: '2026-04-07' }
    const now = at('2026-04-07T20:00:00Z')
    // Already the 8th in Tokyo: the range is over.
    expect(buildPeriodBuckets('month', range, 'Asia/Tokyo', now)[0].partial).toBe(false)
    expect(buildPeriodBuckets('month', range, 'UTC', now)[0].partial).toBe(true)
  })
})

describe('previousPeriod', () => {
  it('is the same number of days right before', () => {
    expect(previousPeriod({ from: '2026-04-02', to: '2026-04-08' })).toEqual({
      from: '2026-03-26',
      to: '2026-04-01',
    })
    expect(previousPeriod({ from: '2026-03-01', to: '2026-03-01' })).toEqual({
      from: '2026-02-28',
      to: '2026-02-28',
    })
  })
})

describe('buildPeriodBuckets at calendar edges', () => {
  it('splits a year into 12 months, the running one partial and the rest future', () => {
    const year = buildPeriodBuckets('month', { from: '2026-01-01', to: '2026-12-31' }, 'UTC', at('2026-03-15T12:00:00Z'))
    expect(year.map(b => b.label)).toEqual(['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'])
    expect(year[1]).toMatchObject({ from: '2026-02-01', to: '2026-02-28', partial: false, future: false })
    expect(year[2]).toMatchObject({ from: '2026-03-01', to: '2026-03-31', partial: true, future: false })
    expect(year.filter(b => b.future)).toHaveLength(9)
  })

  it('knows February of a leap year', () => {
    const feb = buildPeriodBuckets('day', { from: '2028-02-01', to: '2028-02-29' }, 'UTC', at('2029-01-01T00:00:00Z'))
    expect(feb).toHaveLength(29)
    expect(feb.at(-1)).toMatchObject({ from: '2028-02-29', label: 'Feb 29' })
    expect(buildPeriodBuckets('month', { from: '2028-01-01', to: '2028-12-31' }, 'UTC')[1].to).toBe('2028-02-29')
  })

  it('runs a Monday–Sunday week over the new year', () => {
    const week = buildPeriodBuckets('day', { from: '2026-12-28', to: '2027-01-03' }, 'UTC', at('2026-12-31T08:00:00Z'))
    expect(week.map(b => b.label)).toEqual(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'])
    expect(week.map(b => (b.partial ? 'p' : b.future ? 'f' : '-')).join('')).toBe('---pfff')
  })

  it('uses the day in the user\'s timezone for partial and future', () => {
    const range = { from: '2026-12-28', to: '2027-01-03' }
    // 23:30 UTC on Dec 31 is already Jan 1 in Bucharest, still Dec 31 in New York.
    const now = at('2026-12-31T23:30:00Z')
    expect(buildPeriodBuckets('day', range, 'Europe/Bucharest', now).findIndex(b => b.partial)).toBe(4)
    expect(buildPeriodBuckets('day', range, 'America/New_York', now).findIndex(b => b.partial)).toBe(3)
  })

  it('has as many columns as days for a whole year by the day', () => {
    expect(buildPeriodBuckets('day', { from: '2028-01-01', to: '2028-12-31' }, 'UTC')).toHaveLength(366)
  })
})

describe('comparisonPeriod', () => {
  it('is the days right before without a period, or for a day', () => {
    const range = { from: '2026-12-21', to: '2026-12-23' }
    expect(comparisonPeriod(range)).toEqual(previousPeriod(range))
    expect(comparisonPeriod({ from: '2026-12-23', to: '2026-12-23' }, 'day')).toEqual({ from: '2026-12-22', to: '2026-12-22' })
  })

  it('sets a week so far against the same weekdays of last week', () => {
    // Mon–Wed, not the Fri–Sun right before.
    expect(comparisonPeriod({ from: '2026-12-21', to: '2026-12-23' }, 'week')).toEqual({ from: '2026-12-14', to: '2026-12-16' })
    // A whole week is the week before either way.
    expect(comparisonPeriod({ from: '2026-12-14', to: '2026-12-20' }, 'week')).toEqual({ from: '2026-12-07', to: '2026-12-13' })
  })

  it('sets a month so far against the same days of last month', () => {
    expect(comparisonPeriod({ from: '2026-12-01', to: '2026-12-23' }, 'month')).toEqual({ from: '2026-11-01', to: '2026-11-23' })
    expect(comparisonPeriod({ from: '2026-03-01', to: '2026-03-28' }, 'month')).toEqual({ from: '2026-02-01', to: '2026-02-28' })
    // Over the new year.
    expect(comparisonPeriod({ from: '2027-01-01', to: '2027-01-10' }, 'month')).toEqual({ from: '2026-12-01', to: '2026-12-10' })
  })

  it('keeps the same number of days when months differ in length', () => {
    // All of February against its first 28 days of January.
    expect(comparisonPeriod({ from: '2026-02-01', to: '2026-02-28' }, 'month')).toEqual({ from: '2026-01-01', to: '2026-01-28' })
    // February can't hold 31 days: the 31 right before.
    const march = { from: '2026-03-01', to: '2026-03-31' }
    expect(comparisonPeriod(march, 'month')).toEqual(previousPeriod(march))
    // March 30 so far: Feb 1 + 30 days would run into March.
    expect(comparisonPeriod({ from: '2026-03-01', to: '2026-03-30' }, 'month')).toEqual({ from: '2026-01-30', to: '2026-02-28' })
  })

  it('sets a year so far against the same days last year', () => {
    expect(comparisonPeriod({ from: '2026-01-01', to: '2026-12-23' }, 'year')).toEqual({ from: '2025-01-01', to: '2025-12-23' })
    // A leap year so far: one day later in the calendar, same number of days.
    expect(comparisonPeriod({ from: '2029-01-01', to: '2029-03-01' }, 'year')).toEqual({ from: '2028-01-01', to: '2028-02-29' })
    // All of a leap year can't fit in the one before.
    const leap = { from: '2028-01-01', to: '2028-12-31' }
    expect(comparisonPeriod(leap, 'year')).toEqual(previousPeriod(leap))
  })

  it('always has as many days as the range and ends before it', () => {
    for (const period of ['day', 'week', 'month', 'year'] as const) {
      for (let to = '2027-01-01'; to <= '2028-12-31'; to = addDays(to, 13)) {
        const range = { from: to.slice(0, 7) + '-01', to }
        const before = comparisonPeriod(range, period)
        expect(daysInPeriod(before)).toBe(daysInPeriod(range))
        expect(before.to < range.from).toBe(true)
      }
    }
  })
})

describe('periodsBetween', () => {
  it('adds the days between as a period of their own', () => {
    expect(periodsBetween({ from: '2026-11-01', to: '2026-11-23' }, { from: '2026-12-01', to: '2026-12-23' })).toEqual([
      { from: '2026-11-01', to: '2026-11-23' },
      { from: '2026-11-24', to: '2026-11-30' },
      { from: '2026-12-01', to: '2026-12-23' },
    ])
  })

  it('is just the two when they follow on', () => {
    const before = { from: '2026-12-14', to: '2026-12-20' }
    const range = { from: '2026-12-21', to: '2026-12-27' }
    expect(periodsBetween(before, range)).toEqual([before, range])
  })
})

function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10)
}
