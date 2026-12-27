import { safeFetch } from '../common/safe-outbound-url'
import { classifyConnectionError, sanitizeErrorMessage } from '../connections/connection-health'
import { describePosthogError, PosthogApiClient, PosthogApiError } from './posthog-api.client'

jest.mock('../common/safe-outbound-url', () => ({
  POSTHOG_CLOUD_HOSTS: ['us.posthog.com', 'eu.posthog.com', 'app.posthog.com'],
  safeFetch: jest.fn(),
}))

const mockFetch = safeFetch as jest.MockedFunction<typeof safeFetch>
const KEY = 'phx_supersecretkey1234567890abcdef'

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })

const client = () => new PosthogApiClient({ apiKey: KEY, projectId: '42', host: 'https://us.posthog.com/' })

async function failure(p: Promise<unknown>): Promise<PosthogApiError> {
  try {
    await p
  } catch (err) {
    expect(err).toBeInstanceOf(PosthogApiError)
    return err as PosthogApiError
  }
  throw new Error('expected a failure')
}

describe('PosthogApiClient — access and permission failures', () => {
  beforeEach(() => mockFetch.mockReset())

  it('revoked / mistyped / other-region key (401) → invalid_key, needs_reauth, no retry', async () => {
    mockFetch.mockResolvedValue(json(401, { type: 'authentication_error', detail: 'Invalid personal API key.' }))
    const err = await failure(client().queryHogql('SELECT 1'))
    expect(err.reason).toBe('invalid_key')
    expect(err.userMessage).toMatch(/didn't accept the API key/)
    expect(classifyConnectionError(err)).toBe('needs_reauth')
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('key missing the query:read scope (403) → missing_permission, names the scope', async () => {
    mockFetch.mockResolvedValue(
      json(403, { type: 'authentication_error', code: 'permission_denied', detail: "API key missing required scope 'query:read'" }),
    )
    const err = await failure(client().queryHogql('SELECT 1'))
    expect(err.reason).toBe('missing_permission')
    expect(err.userMessage).toContain("query:read")
    expect(classifyConnectionError(err)).toBe('needs_reauth')
  })

  it('a missing project:read scope is still a permission problem, not "no access to project"', async () => {
    mockFetch.mockResolvedValue(json(403, { detail: "API key missing required scope 'project:read'" }))
    expect((await failure(client().getJson('/'))).reason).toBe('missing_permission')
  })

  it('key limited to other projects (403) → no_project_access', async () => {
    mockFetch.mockResolvedValue(json(403, { detail: 'API key does not have access to the requested project.' }))
    const err = await failure(client().queryHogql('SELECT 1'))
    expect(err.reason).toBe('no_project_access')
  })

  it('deleted project or wrong region (404) → project_not_found, recorded as needs_setup (pick the project again)', async () => {
    mockFetch.mockResolvedValue(json(404, { detail: 'Not found.' }))
    const err = await failure(client().queryHogql('SELECT 1'))
    expect(err.reason).toBe('project_not_found')
    expect(err.userMessage).toMatch(/US vs\. EU/)
    expect(classifyConnectionError(err)).toBe('needs_setup')
  })

  it('never puts the API key in a message, log line or stored error', async () => {
    mockFetch.mockResolvedValue(json(401, { detail: `bad key ${KEY}` }))
    const err = await failure(client().queryHogql('SELECT 1'))
    expect(err.userMessage).not.toContain(KEY)
    expect(sanitizeErrorMessage(err.message)).not.toContain(KEY)
    // The key goes in the header, never the URL.
    expect(String(mockFetch.mock.calls[0][0])).not.toContain(KEY)
    expect((mockFetch.mock.calls[0][1]!.headers as Record<string, string>).Authorization).toBe(`Bearer ${KEY}`)
  })
})

describe('PosthogApiClient — rate limits, 5xx, timeouts', () => {
  beforeEach(() => mockFetch.mockReset())

  it('retries a 429 once after Retry-After, then succeeds', async () => {
    mockFetch
      .mockResolvedValueOnce(json(429, { detail: 'Request was throttled.' }, { 'retry-after': '0' }))
      .mockResolvedValueOnce(json(200, { results: [[5]] }))
    await expect(client().queryHogql('SELECT 1')).resolves.toEqual({ results: [[5]] })
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('gives up after ONE retry — a persistent 429 fails as rate_limited, never loops', async () => {
    mockFetch.mockResolvedValue(json(429, { detail: 'throttled' }, { 'retry-after': '0' }))
    const err = await failure(client().queryHogql('SELECT 1'))
    expect(err.reason).toBe('rate_limited')
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('does not wait out a long Retry-After (an hourly quota): fails at once', async () => {
    mockFetch.mockResolvedValue(json(429, { detail: 'throttled' }, { 'retry-after': '3600' }))
    expect((await failure(client().queryHogql('SELECT 1'))).reason).toBe('rate_limited')
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('retries a 503 once; a 500 is not retried', async () => {
    mockFetch
      .mockResolvedValueOnce(json(503, {}, { 'retry-after': '0' }))
      .mockResolvedValueOnce(json(200, { results: [] }))
    await expect(client().queryHogql('SELECT 1')).resolves.toEqual({ results: [] })

    mockFetch.mockReset()
    mockFetch.mockResolvedValue(json(500, { detail: 'boom' }))
    const err = await failure(client().queryHogql('SELECT 1'))
    expect(err.reason).toBe('upstream_error')
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('a query that runs past the timeout fails as timeout (not a hang, not a retry)', async () => {
    const timeout = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })
    mockFetch.mockRejectedValue(timeout)
    const err = await failure(client().queryHogql('SELECT 1'))
    expect(err.reason).toBe('timeout')
    expect(mockFetch).toHaveBeenCalledTimes(1)
    // Every request carries an abort signal.
    expect(mockFetch.mock.calls[0][1]!.signal).toBeDefined()
  })

  it('network / DNS failure → unreachable', async () => {
    mockFetch.mockRejectedValue(new Error('getaddrinfo ENOTFOUND posthog.example.com'))
    expect((await failure(client().queryHogql('SELECT 1'))).reason).toBe('unreachable')
  })

  it('a self-hosted host answering 200 with an HTML page → upstream_error', async () => {
    mockFetch.mockResolvedValue(new Response('<html>login</html>', { status: 200 }))
    expect((await failure(client().queryHogql('SELECT 1'))).reason).toBe('upstream_error')
  })

  it('describes errors that are not PostHog errors generically', () => {
    expect(describePosthogError(new Error('x')).reason).toBe('upstream_error')
  })
})

describe('PosthogApiClient — queries and paging', () => {
  beforeEach(() => mockFetch.mockReset())

  it('sends user values as HogQL placeholders, never in the query text', async () => {
    mockFetch.mockResolvedValue(json(200, { results: [] }))
    const evil = "signup' OR 1=1 --"
    await client().queryHogql('SELECT count() FROM events WHERE event = {eventName}', { eventName: evil })
    const [url, init] = mockFetch.mock.calls[0]
    expect(url).toBe('https://us.posthog.com/api/projects/42/query/')
    const body = JSON.parse(String(init!.body))
    expect(body.query.query).not.toContain(evil)
    expect(body.query.values).toEqual({ eventName: evil })
  })

  it('event definitions: follows `next` on the configured host only', async () => {
    mockFetch
      .mockResolvedValueOnce(
        json(200, {
          results: [{ id: '1', name: 'signed_up' }],
          next: 'https://evil.example.com/api/projects/42/event_definitions/?limit=200&offset=200',
        }),
      )
      .mockResolvedValueOnce(json(200, { results: [{ id: '2', name: 'paid' }], next: null }))
    const out = await client().getAllEventDefinitions()
    expect(out.results.map(r => r.name)).toEqual(['signed_up', 'paid'])
    expect(out.truncated).toBe(false)
    expect(mockFetch.mock.calls[1][0]).toBe(
      'https://us.posthog.com/api/projects/42/event_definitions/?limit=200&offset=200',
    )
  })

  it('event definitions on a large project stop at the cap and say so', async () => {
    let offset = 0
    mockFetch.mockImplementation(async () => {
      const page = Array.from({ length: 200 }, (_, i) => ({ id: String(offset + i), name: `e${offset + i}` }))
      offset += 200
      return json(200, { results: page, next: `/api/projects/42/event_definitions/?offset=${offset}` })
    })
    const out = await client().getAllEventDefinitions(1000)
    expect(out.results).toHaveLength(1000)
    expect(out.truncated).toBe(true)
    expect(mockFetch).toHaveBeenCalledTimes(5)
  })

  it('event definitions on an empty project → [] (not an error)', async () => {
    mockFetch.mockResolvedValue(json(200, { results: [], next: null }))
    await expect(client().getAllEventDefinitions()).resolves.toEqual({ results: [], truncated: false })
  })

  it('persons pages re-root a stored / returned `next` on the configured host', async () => {
    mockFetch.mockResolvedValue(json(200, { results: [], next: null }))
    await client().getPersonsPage('https://attacker.example/api/projects/42/persons/?cursor=abc')
    expect(mockFetch.mock.calls[0][0]).toBe('https://us.posthog.com/api/projects/42/persons/?cursor=abc')
  })
})
