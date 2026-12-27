import type { Logger } from '@nestjs/common'
import type { PosthogApiClient } from '../../posthog-api.client'
import { buildFunnelHogql } from './funnel'
import { HOGQL_MAX_ROWS } from './hogql-utils'
import { buildRetentionHogql, fetchPosthogRetention } from './retention'
import {
  fetchPosthogEventCountByBucket,
  fetchPosthogSourcesByBucket,
  fetchPosthogSourcesTotals,
  fetchPosthogVisitorsTotal,
} from './sources'
import { fetchPosthogPagesList } from './pages'
import { fetchPosthogUsersList } from './users'

const logger = { debug: jest.fn(), error: jest.fn(), warn: jest.fn(), log: jest.fn() } as unknown as Logger
const clientWith = (queryHogql: jest.Mock) => ({ queryHogql }) as unknown as PosthogApiClient
const sentQuery = (q: jest.Mock, call = 0) => q.mock.calls[call][0] as string
const sentValues = (q: jest.Mock, call = 0) => q.mock.calls[call][1] as Record<string, unknown>

describe('HogQL safety', () => {
  it('event names travel as values, never spliced into the query', async () => {
    const q = jest.fn().mockResolvedValue({ results: [] })
    const evil = "x' OR 1=1 --"
    await fetchPosthogEventCountByBucket(clientWith(q), evil, '2026-12-01', '2026-12-07', 'daily', logger)
    expect(sentQuery(q)).not.toContain(evil)
    expect(sentValues(q)).toMatchObject({ eventName: evil, dateFrom: '2026-12-01', dateTo: '2026-12-07' })
  })

  it('a hostile timezone collapses to UTC', async () => {
    const q = jest.fn().mockResolvedValue({ results: [] })
    await fetchPosthogVisitorsTotal(clientWith(q), '2026-12-01', '2026-12-07', logger, "UTC'); DROP TABLE x --")
    expect(sentQuery(q)).toContain("toTimeZone(timestamp, 'UTC')")
    expect(sentQuery(q)).not.toContain('DROP')
  })

  it('rejects a malformed date before anything is sent', async () => {
    const q = jest.fn()
    await expect(
      fetchPosthogVisitorsTotal(clientWith(q), "2026-12-01' OR 1=1", '2026-12-07', logger),
    ).rejects.toThrow(/Invalid date/)
    expect(q).not.toHaveBeenCalled()
  })

  it('both ends of the range are inclusive, in the user timezone', async () => {
    const q = jest.fn().mockResolvedValue({ results: [[3]] })
    await fetchPosthogVisitorsTotal(clientWith(q), '2026-12-01', '2026-12-01', logger, 'Europe/Berlin')
    expect(sentQuery(q)).toContain(
      "(toDate(toTimeZone(timestamp, 'Europe/Berlin')) BETWEEN toDate({dateFrom}) AND toDate({dateTo}))",
    )
  })
})

describe('empty project / missing events', () => {
  it('no rows is a real zero, not an error', async () => {
    const q = jest.fn().mockResolvedValue({ results: [] })
    await expect(fetchPosthogVisitorsTotal(clientWith(q), '2026-12-01', '2026-12-07', logger)).resolves.toBe(0)
    await expect(fetchPosthogSourcesTotals(clientWith(q), '2026-12-01', '2026-12-07', logger)).resolves.toEqual([])
    await expect(fetchPosthogPagesList(clientWith(q), '2026-12-01', '2026-12-07', 10, logger)).resolves.toEqual([])
    await expect(fetchPosthogUsersList(clientWith(q), '2026-12-01', '2026-12-07', 10, logger)).resolves.toEqual([])
  })

  it('a missing `results` key (odd response) is treated as no rows', async () => {
    const q = jest.fn().mockResolvedValue({})
    await expect(fetchPosthogVisitorsTotal(clientWith(q), '2026-12-01', '2026-12-07', logger)).resolves.toBe(0)
  })

  it('a failed query throws — never an empty list standing in for "PostHog is down"', async () => {
    const q = jest.fn().mockRejectedValue(new Error('PostHog API error 503'))
    await expect(fetchPosthogSourcesTotals(clientWith(q), '2026-12-01', '2026-12-07', logger)).rejects.toThrow('503')
    await expect(fetchPosthogVisitorsTotal(clientWith(q), '2026-12-01', '2026-12-07', logger)).rejects.toThrow('503')
  })
})

describe('fetchPosthogSourcesTotals (Sources panel)', () => {
  it('counts unique people per source over the whole range — no per-day buckets to add up', async () => {
    const q = jest.fn().mockResolvedValue({ results: [['google.com', '12'], [null, 3]] })
    const rows = await fetchPosthogSourcesTotals(clientWith(q), '2026-11-01', '2026-11-30', logger, 'UTC')
    expect(rows).toEqual([
      { source: 'google.com', value: 12 },
      { source: '', value: 3 },
    ])
    const hogql = sentQuery(q)
    expect(hogql).toContain('count(DISTINCT person_id)')
    expect(hogql).toContain('GROUP BY src ')
    expect(hogql).not.toContain('bucket')
    expect(hogql).toMatch(/LIMIT 1000$/)
  })
})

describe('fetchPosthogSourcesByBucket (chart) at scale', () => {
  it('asks for PostHog\'s row maximum and returns chronological rows', async () => {
    const q = jest.fn().mockResolvedValue({
      results: [
        ['2026-12-02', 'google.com', 2],
        ['2026-12-01', 'google.com', 1],
      ],
    })
    const rows = await fetchPosthogSourcesByBucket(clientWith(q), '2026-12-01', '2026-12-02', 'daily', logger)
    expect(sentQuery(q)).toMatch(new RegExp(`LIMIT ${HOGQL_MAX_ROWS}$`))
    expect(rows.map(r => r.bucketKey)).toEqual(['2026-12-01', '2026-12-02'])
  })

  it('normalises hourly bucket keys whatever format PostHog serialises them in', async () => {
    const q = jest.fn().mockResolvedValue({
      results: [
        ['2026-12-01 14:00:00', 'x', 1],
        ['2026-12-01T13:00:00+01:00', 'x', 1],
      ],
    })
    const rows = await fetchPosthogSourcesByBucket(clientWith(q), '2026-12-01', '2026-12-01', 'hourly', logger)
    expect(rows.map(r => r.bucketKey)).toEqual(['2026-12-01T13:00:00', '2026-12-01T14:00:00'])
  })

  it('logs when the row ceiling is hit (large project, long range)', async () => {
    const warn = jest.fn()
    const results = Array.from({ length: HOGQL_MAX_ROWS }, (_, i) => ['2026-12-01', `s${i}`, 1])
    const q = jest.fn().mockResolvedValue({ results })
    await fetchPosthogSourcesByBucket(clientWith(q), '2025-12-01', '2026-12-01', 'daily', {
      ...logger,
      warn,
    } as unknown as Logger)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('oldest buckets are incomplete'))
  })
})

describe('funnel query', () => {
  it('reads only the steps\' events, with names as placeholders', () => {
    const { query, values } = buildFunnelHogql(
      [{ eventName: '$pageview' }, { eventName: "signed'up" }],
      86400,
      '2026-12-01',
      '2026-12-07',
    )
    expect(query).toContain('WHERE event IN ({step0}, {step1}) AND (toDate(')
    expect(query).not.toContain("signed'up")
    expect(values).toMatchObject({ step0: '$pageview', step1: "signed'up" })
  })
})

describe('retention', () => {
  const config = { startEvent: '$pageview', returnEvent: '$pageview', period: 'day' as const, cohortCount: 3, retentionPeriods: 3 }

  it('bounds the returns scan by a constant date, not only by the join', () => {
    const { returnsQuery } = buildRetentionHogql(config, '2026-12-10')
    expect(returnsQuery).toContain(
      "toDate(toTimeZone(e.timestamp, 'UTC')) >= toDate({dateTo}) - INTERVAL 6 DAY",
    )
  })

  it('returns only the newest `cohortCount` cohorts, oldest first', async () => {
    const q = jest
      .fn()
      .mockResolvedValueOnce({
        results: [
          ['2026-12-10', 5],
          ['2026-12-09', 4],
          ['2026-12-08', 3],
          ['2026-12-07', 2],
          ['2026-12-06', 1],
        ],
      })
      .mockResolvedValueOnce({ results: [['2026-12-08', 0, 3], ['2026-12-08', 1, 2]] })
    const out = await fetchPosthogRetention(clientWith(q), config, '2026-12-10', logger)
    expect(out.cohorts.map(c => c.startDate)).toEqual(['2026-12-08', '2026-12-09', '2026-12-10'])
    expect(out.cohorts[0].returns).toEqual([3, 2, 0])
    // Today's cohort: only period 0 can have happened yet.
    expect(out.cohorts[2].returns).toEqual([0, null, null])
  })

  it('throws when PostHog fails instead of showing an empty heatmap', async () => {
    const q = jest.fn().mockRejectedValue(new Error('PostHog API error 500'))
    await expect(fetchPosthogRetention(clientWith(q), config, '2026-12-10', logger)).rejects.toThrow('500')

    const q2 = jest.fn().mockResolvedValueOnce({ results: [['2026-12-10', 1]] }).mockRejectedValueOnce(new Error('x'))
    await expect(fetchPosthogRetention(clientWith(q2), config, '2026-12-10', logger)).rejects.toThrow('x')
  })

  it('no cohorts yet (new project) → empty, without a second query', async () => {
    const q = jest.fn().mockResolvedValue({ results: [] })
    await expect(fetchPosthogRetention(clientWith(q), config, '2026-12-10', logger)).resolves.toEqual({
      cohorts: [],
      periodLabel: 'day',
    })
    expect(q).toHaveBeenCalledTimes(1)
  })
})
