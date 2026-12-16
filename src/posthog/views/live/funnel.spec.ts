import type { Logger } from '@nestjs/common'
import type { PosthogApiClient } from '../../posthog-api.client'
import { fetchPosthogFunnel } from './funnel'

const logger = { debug: jest.fn(), error: jest.fn() } as unknown as Logger
const steps = [{ eventName: '$pageview' }, { eventName: 'signed_up' }, { eventName: 'paid' }]
const run = (queryHogql: jest.Mock) =>
  fetchPosthogFunnel(
    { queryHogql } as unknown as PosthogApiClient,
    steps,
    604800,
    '2026-12-01',
    '2026-12-16',
    logger,
  )

describe('fetchPosthogFunnel', () => {
  it('counts everyone who reached at least each step', async () => {
    const { steps: rows } = await run(jest.fn().mockResolvedValue({ results: [[1, 60], [2, 30], [3, 10]] }))
    expect(rows.map(r => r.count)).toEqual([100, 40, 10])
    expect(rows[2]).toMatchObject({ conversionFromStart: 0.1, conversionFromPrev: 0.25 })
  })

  it('keeps steps nobody reached, at zero', async () => {
    const { steps: rows } = await run(jest.fn().mockResolvedValue({ results: [[1, 57]] }))
    expect(rows.map(r => r.count)).toEqual([57, 0, 0])
  })

  it('throws when PostHog fails instead of returning an empty funnel', async () => {
    await expect(run(jest.fn().mockRejectedValue(new Error('down')))).rejects.toThrow('down')
  })
})
