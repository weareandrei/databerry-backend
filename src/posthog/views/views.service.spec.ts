// Imports reach the encryption module, which validates the key at import time.
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

import { HttpException } from '@nestjs/common'
import { safeFetch } from '../../common/safe-outbound-url'
import { classifyConnectionError } from '../../connections/connection-health'
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { PosthogViewsService } = require('./views.service') as typeof import('./views.service')
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { PosthogCredentialsService } = require('../connection/credentials') as typeof import('../connection/credentials')

jest.mock('../../common/safe-outbound-url', () => ({
  POSTHOG_CLOUD_HOSTS: ['us.posthog.com'],
  safeFetch: jest.fn(),
}))

const mockFetch = safeFetch as jest.MockedFunction<typeof safeFetch>
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })
const CREDS = { apiKey: 'phx_secret_key_value', projectId: '1', host: 'https://us.posthog.com' }

function makeService(viewConfig: Record<string, unknown>) {
  const health = {
    markOk: jest.fn(),
    markFailure: jest.fn(async (_id: string, err: unknown) => classifyConnectionError(err)),
  }
  const connections = { findIdByConnectionAndUser: jest.fn().mockResolvedValue({ data: { id: 'c1' }, error: null }) }
  const views = {
    findConfigById: jest.fn().mockResolvedValue({ data: { config: viewConfig }, error: null }),
    upsertSingleDayValue: jest.fn(),
  }
  const creds = { getCredentials: jest.fn().mockResolvedValue(CREDS) }
  const svc = new PosthogViewsService(connections as never, views as never, creds as never, health as never)
  return { svc, health, views }
}

async function thrown(p: Promise<unknown>): Promise<HttpException> {
  try {
    await p
  } catch (err) {
    return err as HttpException
  }
  throw new Error('expected a failure')
}

beforeEach(() => mockFetch.mockReset())

describe('PosthogViewsService — what reaches the browser', () => {
  it('a failure is a 502 saying why (reason + message), with no key and no raw body', async () => {
    mockFetch.mockResolvedValue(json(403, { detail: "API key missing required scope 'query:read'" }))
    const { svc, health } = makeService({ eventName: 'signed_up' })
    const err = await thrown(svc.fetchLiveValue('c1', 'v1', 'u1', '2026-12-01', '2026-12-01'))
    expect(err.getStatus()).toBe(502)
    const body = err.getResponse() as Record<string, unknown>
    expect(body).toMatchObject({ statusCode: 502, integration: 'posthog', reason: 'missing_permission' })
    expect(String(body.message)).toContain('query:read')
    expect(JSON.stringify(body)).not.toContain(CREDS.apiKey)
    expect(health.markFailure).toHaveBeenCalledWith('c1', expect.anything())
  })

  it('a view with no event configured is "unavailable / missing_event", not 0', async () => {
    const { svc } = makeService({})
    await expect(svc.fetchLiveValue('c1', 'v1', 'u1', '2026-12-01', '2026-12-01')).resolves.toEqual({
      value: null,
      unavailable: true,
      reason: 'missing_event',
    })
    await expect(svc.fetchChartData('c1', 'v1', 'u1', '2026-12-01', '2026-12-07')).resolves.toMatchObject({
      unavailable: true,
      reason: 'missing_event',
    })
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('an event that never fired is a real 0 (and stored for single-day tiles)', async () => {
    mockFetch.mockResolvedValue(json(200, { results: [[0]] }))
    const { svc, views } = makeService({ eventName: 'never_fired' })
    await expect(svc.fetchLiveValue('c1', 'v1', 'u1', '2026-12-01', '2026-12-01')).resolves.toEqual({ value: '0' })
    expect(views.upsertSingleDayValue).toHaveBeenCalledWith('v1', '0', '2026-12-01')
  })

  it('daily chart: one point per day, empty days at 0', async () => {
    mockFetch.mockResolvedValue(json(200, { results: [['2026-12-03', 4]] }))
    const { svc } = makeService({ eventName: 'signed_up' })
    const { points } = await svc.fetchChartData('c1', 'v1', 'u1', '2026-12-01', '2026-12-04')
    expect(points.map(p => p.value)).toEqual([0, 0, 4, 0])
  })

  it('retention failures are recorded and thrown — not an empty heatmap', async () => {
    mockFetch.mockResolvedValue(json(500, { detail: 'boom' }))
    const { svc, health } = makeService({ startEvent: '$pageview' })
    const err = await thrown(svc.fetchRetention('c1', 'v1', 'u1', undefined, '2026-12-10'))
    expect(err.getStatus()).toBe(502)
    expect(health.markFailure).toHaveBeenCalled()
  })
})

describe('PosthogCredentialsService.getEventDefinitions', () => {
  function makeCreds() {
    const repo = {
      findByConnectionIdWithUser: jest.fn().mockResolvedValue({
        data: { api_key: CREDS.apiKey, project_id: '1', host: CREDS.host, connections: { user_id: 'u1' } },
        error: null,
      }),
    }
    const connections = { findIdByConnectionAndUser: jest.fn().mockResolvedValue({ data: { id: 'c1' }, error: null }) }
    return new PosthogCredentialsService(repo as never, connections as never)
  }

  it('counts 30-day volume inside PostHog (one aggregate), not from a sample of raw events', async () => {
    mockFetch.mockImplementation(async (url, init) => {
      if (String(url).includes('/event_definitions/')) {
        return json(200, {
          results: [
            { id: '1', name: '$pageview', volume_30_day: null, last_seen_at: null },
            { id: '2', name: 'signed_up', volume_30_day: null, last_seen_at: null },
            { id: '3', name: 'old_event', volume_30_day: null, last_seen_at: null },
          ],
        })
      }
      expect(JSON.parse(String(init!.body)).query.query).toContain('GROUP BY event')
      return json(200, { results: [['$pageview', 250000, 'https://x.io/'], ['signed_up', '42', null]] })
    })
    const defs = await makeCreds().getEventDefinitions('c1', 'u1')
    expect(defs.map(d => [d.name, d.computed_volume, d.last_url])).toEqual([
      ['$pageview', 250000, 'https://x.io/'],
      ['signed_up', 42, null],
      ['old_event', 0, null],
    ])
    expect(mockFetch.mock.calls.some(([u]) => String(u).includes('/events/'))).toBe(false)
  })

  it('still lists events when the volume query fails (e.g. no query:read)', async () => {
    mockFetch.mockImplementation(async url =>
      String(url).includes('/event_definitions/')
        ? json(200, { results: [{ id: '1', name: 'signed_up', volume_30_day: 7, last_seen_at: null }] })
        : json(403, { detail: "API key missing required scope 'query:read'" }),
    )
    const defs = await makeCreds().getEventDefinitions('c1', 'u1')
    expect(defs).toEqual([expect.objectContaining({ name: 'signed_up', volume_30_day: 7, computed_volume: 0 })])
  })

  it('a key without event_definition:read fails loudly', async () => {
    mockFetch.mockResolvedValue(json(403, { detail: "API key missing required scope 'event_definition:read'" }))
    await expect(makeCreds().getEventDefinitions('c1', 'u1')).rejects.toMatchObject({ reason: 'missing_permission' })
  })
})
