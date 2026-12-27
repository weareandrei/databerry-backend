// chart-metrics pulls in the encryption module, which checks the key at import time.
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

import { buildBuckets } from './buckets'
/* eslint-disable-next-line @typescript-eslint/no-require-imports */
const { revenuePerBucket } = require('./chart-metrics') as typeof import('./chart-metrics')

const hours = (day: string, tz: string) => buildBuckets('daily', day, day, tz)
const lengthsInHours = (day: string, tz: string) =>
  hours(day, tz).map(b => (b.end.getTime() - b.start.getTime()) / 3_600_000)

describe('buildBuckets daily (the hour chart)', () => {
  it('has 24 wall-clock hours keyed the way GA and PostHog write them', () => {
    const day = hours('2026-12-23', 'Europe/Bucharest')
    expect(day).toHaveLength(24)
    expect(day[0]).toMatchObject({
      label: '12am',
      gaKey: '2026122300',
      phHourlyKey: '2026-12-23T00:00:00',
      phDailyKey: '2026-12-23',
      start: new Date('2026-12-22T22:00:00Z'),
      end: new Date('2026-12-22T23:00:00Z'),
    })
    expect(day[23]).toMatchObject({ label: '11pm', gaKey: '2026122323', end: new Date('2026-12-23T22:00:00Z') })
    expect(day.map(b => b.label).slice(11, 14)).toEqual(['11am', '12pm', '1pm'])
  })

  it('starts at local midnight on :30 and :45 zones', () => {
    expect(hours('2026-12-23', 'Asia/Kolkata')[0].start).toEqual(new Date('2026-12-22T18:30:00Z'))
    expect(hours('2026-12-23', 'Asia/Kathmandu')[0].start).toEqual(new Date('2026-12-22T18:15:00Z'))
    expect(lengthsInHours('2026-12-23', 'Asia/Kolkata').every(h => h === 1)).toBe(true)
  })

  it('covers a 23-hour day: the skipped hour is empty, the rest stay under their own label', () => {
    // Bucharest skips 03:00–04:00 on Mar 29.
    const day = hours('2026-03-29', 'Europe/Bucharest')
    expect(lengthsInHours('2026-03-29', 'Europe/Bucharest')[3]).toBe(0)
    expect(day[4]).toMatchObject({ label: '4am', gaKey: '2026032904', start: new Date('2026-03-29T01:00:00Z') })
    // The last column is 11pm of that day, not midnight of the next.
    expect(day[23]).toMatchObject({ gaKey: '2026032923', end: new Date('2026-03-29T21:00:00Z') })
    expect(lengthsInHours('2026-03-29', 'Europe/Bucharest').reduce((a, b) => a + b)).toBe(23)
  })

  it('covers a 25-hour day: the repeated hour is one two-hour column, 11pm is still there', () => {
    // Bucharest goes back from 04:00 to 03:00 on Oct 25.
    const lengths = lengthsInHours('2026-10-25', 'Europe/Bucharest')
    expect(lengths[3]).toBe(2)
    expect(lengths.reduce((a, b) => a + b)).toBe(25)
    expect(hours('2026-10-25', 'Europe/Bucharest')[23]).toMatchObject({
      label: '11pm',
      gaKey: '2026102523',
      end: new Date('2026-10-25T22:00:00Z'),
    })
  })

  it('does the same in New York and Sydney', () => {
    expect(lengthsInHours('2026-03-08', 'America/New_York')[2]).toBe(0)
    expect(lengthsInHours('2026-11-01', 'America/New_York')[1]).toBe(2)
    expect(lengthsInHours('2026-04-05', 'Australia/Sydney')[2]).toBe(2)
    expect(lengthsInHours('2026-10-04', 'Australia/Sydney')[2]).toBe(0)
    expect(hours('2026-04-05', 'Australia/Sydney')[0].start).toEqual(new Date('2026-04-04T13:00:00Z'))
  })

  it('leaves no gap and no overlap between columns', () => {
    for (const [day, tz] of [
      ['2026-03-29', 'Europe/Bucharest'],
      ['2026-10-25', 'Europe/Bucharest'],
      ['2026-12-23', 'Asia/Kolkata'],
      ['2026-04-05', 'Australia/Lord_Howe'], // goes back half an hour
    ]) {
      const b = hours(day, tz)
      for (let h = 1; h < 24; h++) expect(b[h].start).toEqual(b[h - 1].end)
    }
  })
})

describe('revenuePerBucket', () => {
  const at = (iso: string) => Math.floor(Date.parse(iso) / 1000)

  it('puts Stripe hours counted from midnight under the wall-clock hour on a DST day', () => {
    // Stripe's hourly keys are midnight + n hours: after the clocks go back,
    // the 5th such hour is the second 3am.
    const day = hours('2026-10-25', 'Europe/Bucharest')
    const midnight = Date.parse('2026-10-24T21:00:00Z')
    const keys = [3, 4, 5, 24].map(n => Math.floor((midnight + n * 3_600_000) / 1000))
    const out = revenuePerBucket(day, {
      currency: 'usd',
      buckets: keys.map(bucketUnix => ({ bucketUnix, value: 100 })),
    })
    expect(out[3]).toBe(2) // both 3ams
    expect(out[4]).toBe(1)
    expect(out[23]).toBe(1) // 11pm: the 25th hour
    expect(out.reduce((a, b) => a + b)).toBe(4)
  })

  it('uses the currency\'s own minor units', () => {
    const day = hours('2026-12-23', 'UTC')
    const one = (currency: string) =>
      revenuePerBucket(day, { currency, buckets: [{ bucketUnix: at('2026-12-23T05:00:00Z'), value: 5000 }] })[5]
    expect(one('usd')).toBe(50)
    expect(one('jpy')).toBe(5000)
  })

  it('drops what falls outside the day and copes with nothing', () => {
    const day = hours('2026-12-23', 'UTC')
    expect(
      revenuePerBucket(day, { currency: 'usd', buckets: [{ bucketUnix: at('2026-12-24T00:00:00Z'), value: 100 }] }),
    ).toEqual(new Array(24).fill(0))
    expect(revenuePerBucket(day, { currency: null, buckets: [] })).toEqual(new Array(24).fill(0))
  })
})
