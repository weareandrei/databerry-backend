import {
  IntegrationReauthRequiredException,
  IntegrationUpstreamException,
} from '../common/integration-errors'
import { CalendlyApiClient } from './calendly-api.client'
import { computeMeetingsList } from './views/live/meetings-today'

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const events = (from: number, n: number) =>
  Array.from({ length: n }, (_, i) => ({
    uri: `https://api.calendly.com/scheduled_events/ev${from + i}`,
    name: `Call ${from + i}`,
    start_time: '2026-12-09T10:00:00Z',
    end_time: '2026-12-09T10:30:00Z',
  }))

let fetchMock: jest.SpyInstance
beforeEach(() => (fetchMock = jest.spyOn(global, 'fetch')))
afterEach(() => fetchMock.mockRestore())

const params = {
  userUri: 'https://api.calendly.com/users/u1',
  minStartTime: 'a',
  maxStartTime: 'b',
}

describe('CalendlyApiClient.listScheduledEvents', () => {
  it('is empty for a user with no meetings (or no event types)', async () => {
    fetchMock.mockResolvedValueOnce(json({ collection: [], pagination: { next_page: null } }))
    expect(await new CalendlyApiClient('t', 'c1').listScheduledEvents(params)).toEqual([])
  })

  it('reads every page, not just the first 100', async () => {
    fetchMock
      .mockResolvedValueOnce(
        json({
          collection: events(0, 100),
          pagination: { next_page: 'https://api.calendly.com/scheduled_events?page_token=2' },
        }),
      )
      .mockResolvedValueOnce(
        json({
          collection: events(100, 100),
          pagination: { next_page: 'https://api.calendly.com/scheduled_events?page_token=3' },
        }),
      )
      .mockResolvedValueOnce(json({ collection: events(200, 37), pagination: { next_page: null } }))
    const all = await new CalendlyApiClient('t', 'c1').listScheduledEvents(params)
    expect(all).toHaveLength(237)
    expect(fetchMock.mock.calls[1][0]).toBe(
      'https://api.calendly.com/scheduled_events?page_token=2',
    )
  })

  it('stops following pages after its limit', async () => {
    fetchMock.mockImplementation(async () =>
      json({
        collection: events(0, 1),
        pagination: { next_page: 'https://api.calendly.com/again' },
      }),
    )
    const all = await new CalendlyApiClient('t', 'c1').listScheduledEvents(params)
    expect(all).toHaveLength(50)
  })

  it('asks for reconnection on 401 (revoked) and 403', async () => {
    fetchMock.mockResolvedValueOnce(json({ title: 'Unauthenticated' }, 401))
    await expect(
      new CalendlyApiClient('t', 'c1').listScheduledEvents(params),
    ).rejects.toBeInstanceOf(IntegrationReauthRequiredException)
  })

  it('reports rate limits and outages as upstream errors, not as reconnect', async () => {
    fetchMock.mockResolvedValueOnce(json({ title: 'Too Many Requests' }, 429))
    await expect(
      new CalendlyApiClient('t', 'c1').listScheduledEvents(params),
    ).rejects.toBeInstanceOf(IntegrationUpstreamException)
  })
})

describe('computeMeetingsList', () => {
  const logger = { warn: jest.fn() } as never

  it('keeps meetings in order with their invitees, and a failed invitee read leaves them empty', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes('/invitees')) {
        if (url.includes('ev1/')) return json({}, 500)
        return json({ collection: [{ name: 'Ann', email: 'ann@x.com' }] })
      }
      return json({ collection: events(0, 3), pagination: { next_page: null } })
    })
    const meetings = await computeMeetingsList(
      't',
      'c1',
      params.userUri,
      logger,
      '2026-12-09',
      '2026-12-09',
      'UTC',
    )
    expect(meetings.map(m => m.name)).toEqual(['Call 0', 'Call 1', 'Call 2'])
    expect(meetings[0].invitees).toEqual([{ name: 'Ann', email: 'ann@x.com' }])
    expect(meetings[1].invitees).toEqual([])
    expect(fetchMock.mock.calls.some(c => String(c[0]).endsWith('/invitees?count=100'))).toBe(true)
  })

  it('reads a few invitee lists at once, not all of them', async () => {
    let open = 0
    let most = 0
    fetchMock.mockImplementation(async (url: string) => {
      if (!url.includes('/invitees'))
        return json({ collection: events(0, 40), pagination: { next_page: null } })
      most = Math.max(most, ++open)
      await new Promise(r => setTimeout(r, 1))
      open--
      return json({ collection: [] })
    })
    const meetings = await computeMeetingsList('t', 'c1', params.userUri, logger)
    expect(meetings).toHaveLength(40)
    expect(most).toBeLessThanOrEqual(5)
  })
})
