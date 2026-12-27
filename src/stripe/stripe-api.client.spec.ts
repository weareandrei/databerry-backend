import { Logger, UnauthorizedException } from '@nestjs/common'
import { classifyConnectionError } from '../connections/connection-health'
import { StripeApiClient, StripePermissionError, retryDelayMs } from './stripe-api.client'

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

describe('StripeApiClient', () => {
  const fetchMock = jest.fn()
  const client = new StripeApiClient('rk_test_abcdefgh12345678')

  beforeAll(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
  })
  beforeEach(() => {
    fetchMock.mockReset()
    global.fetch = fetchMock as unknown as typeof fetch
    jest.useFakeTimers()
  })
  afterEach(() => jest.useRealTimers())

  /** Run `get` while letting the retry sleeps elapse. */
  async function get(path: string): Promise<Record<string, unknown>> {
    const done = client.get(path).then(
      v => ({ v }),
      e => ({ e }),
    )
    await jest.advanceTimersByTimeAsync(120_000)
    const r = (await done) as { v?: Record<string, unknown>; e?: unknown }
    if ('e' in r) throw r.e
    return r.v!
  }

  it('retries a rate limit (429) and returns the later answer', async () => {
    fetchMock
      .mockResolvedValueOnce(json(429, { error: { message: 'Too many requests' } }))
      .mockResolvedValueOnce(json(200, { data: [{ id: 'ch_1' }], has_more: false }))
    await expect(get('charges')).resolves.toEqual({ data: [{ id: 'ch_1' }], has_more: false })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('retries 5xx and network errors, then gives up after 4 attempts', async () => {
    fetchMock
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockImplementation(async () => json(503, { error: { message: 'unavailable' } }))
    await expect(get('charges')).rejects.toThrow('Stripe 503: unavailable')
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('does not retry when Stripe says a retry is pointless', async () => {
    fetchMock.mockImplementation(async () =>
      json(500, { error: { message: 'bad' } }, { 'stripe-should-retry': 'false' }),
    )
    await expect(get('charges')).rejects.toThrow('Stripe 500: bad')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('maps an invalid / revoked key (401) to needs_reauth, without retrying', async () => {
    fetchMock.mockImplementation(async () => json(401, { error: { message: 'Invalid API Key provided: rk_test_****5678' } }))
    const err = await get('charges').catch(e => e)
    expect(err).toBeInstanceOf(UnauthorizedException)
    expect(classifyConnectionError(err)).toBe('needs_reauth')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('maps a restricted key without the permission (403) to needs_setup, naming the resource', async () => {
    const message =
      "The provided key 'rk_test_****5678' does not have the required permissions for this endpoint on account 'acct_123'."
    fetchMock.mockImplementation(async () => json(403, { error: { message } }))
    const err = await get('subscriptions?status=all').catch(e => e)
    expect(err).toBeInstanceOf(StripePermissionError)
    expect(err.resource).toBe('subscriptions')
    // Keeps Stripe's text: account resolution reads the acct id back out of it.
    expect(err.message).toBe(message)
    expect(classifyConnectionError(err)).toBe('needs_setup')
  })

  it('names nested resources by their first segment', () => {
    expect(new StripePermissionError('invoices/in_1', 'x').resource).toBe('invoices')
    expect(new StripePermissionError('checkout/sessions', 'x').resource).toBe('checkout')
  })

  it('passes a timeout signal so a hung call cannot stall a sync', async () => {
    fetchMock.mockImplementation(async () => json(200, { id: 'acct_1' }))
    await get('account')
    expect(fetchMock.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal)
  })
})

describe('retryDelayMs', () => {
  it('honours Retry-After, capped', () => {
    expect(retryDelayMs(0, '3')).toBe(3000)
    expect(retryDelayMs(0, '600')).toBe(20_000)
  })

  it('backs off exponentially without one', () => {
    expect(retryDelayMs(0, null)).toBeGreaterThanOrEqual(1000)
    expect(retryDelayMs(0, null)).toBeLessThan(1500)
    expect(retryDelayMs(2, null)).toBeGreaterThanOrEqual(4000)
    expect(retryDelayMs(10, null)).toBe(20_000)
  })
})
