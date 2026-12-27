import { NotFoundException, UnauthorizedException } from '@nestjs/common'
import {
  ConnectionNeedsSetupException,
  IntegrationReauthRequiredException,
  IntegrationUpstreamException,
} from '../common/integration-errors'
import { PosthogApiError } from '../posthog/posthog-api.client'
import {
  classifyConnectionError,
  describeConnectionError,
  sanitizeErrorMessage,
} from './connection-health'
import { ConnectionHealthService } from './connection-health.service'
import type { SupabaseService } from '../supabase/supabase.service'

describe('classifyConnectionError', () => {
  it('maps auth failures to needs_reauth', () => {
    expect(classifyConnectionError(new IntegrationReauthRequiredException('calendly', 'c1'))).toBe('needs_reauth')
    expect(classifyConnectionError(new UnauthorizedException('Invalid API Key provided'))).toBe('needs_reauth')
    expect(classifyConnectionError(new PosthogApiError(401, { detail: 'bad key' }))).toBe('needs_reauth')
    expect(classifyConnectionError(new PosthogApiError(403, 'forbidden'))).toBe('needs_reauth')
    expect(classifyConnectionError(new Error('{"error":"invalid_grant"}'))).toBe('needs_reauth')
    expect(classifyConnectionError(new Error('Token has been expired or revoked.'))).toBe('needs_reauth')
    expect(
      classifyConnectionError(new Error('MCP server rejected the credentials (HTTP 401). Double-check the token.')),
    ).toBe('needs_reauth')
  })

  it('maps a GA connection without a property to needs_setup', () => {
    expect(classifyConnectionError(new ConnectionNeedsSetupException('c1', 'Select a property'))).toBe('needs_setup')
  })

  it('maps everything else to error, including upstream 403s like a disabled API', () => {
    expect(classifyConnectionError(new IntegrationUpstreamException('google_analytics', 'c1', 'Data API not enabled'))).toBe('error')
    expect(classifyConnectionError(new PosthogApiError(500, 'boom'))).toBe('error')
    expect(classifyConnectionError(new Error('Stripe 429: rate limited'))).toBe('error')
    expect(classifyConnectionError(new NotFoundException('PostHog credentials not found'))).toBe('error')
    expect(classifyConnectionError('weird')).toBe('error')
    expect(classifyConnectionError(new Error('customer 4013 not found'))).toBe('error')
  })
})

describe('provider errors that know their reason (PostHog)', () => {
  it('maps a 404 (project deleted / other region) to needs_setup, not error', () => {
    expect(classifyConnectionError(new PosthogApiError(404, { detail: 'Not found.' }))).toBe('needs_setup')
  })

  it('maps missing permissions and project access to needs_reauth', () => {
    expect(
      classifyConnectionError(new PosthogApiError(403, { detail: "API key missing required scope 'query:read'" })),
    ).toBe('needs_reauth')
    expect(
      classifyConnectionError(new PosthogApiError(403, { detail: 'does not have access to the requested project' })),
    ).toBe('needs_reauth')
  })

  it('stores the sentence the user can act on, not "PostHog API error 403"', () => {
    const err = new PosthogApiError(403, { detail: "API key missing required scope 'query:read'" })
    const message = describeConnectionError(err)
    expect(message).toMatch(/missing a permission/)
    expect(message).toContain('query:read')
    expect(message).not.toMatch(/^PostHog API error/)
    expect(describeConnectionError(new PosthogApiError(404, 'x'))).toMatch(/couldn't find this project/)
  })

  it('still redacts a key that ends up in a userMessage', () => {
    const err = Object.assign(new Error('x'), { userMessage: 'Rejected key phx_abcdef123 for this project' })
    expect(describeConnectionError(err)).not.toContain('phx_abcdef123')
  })

  it('maps the GA "property is gone" exception to needs_setup with its own message', () => {
    const err = new ConnectionNeedsSetupException('c1', 'The GA property was removed. Pick another one.')
    expect(classifyConnectionError(err)).toBe('needs_setup')
    expect(describeConnectionError(err)).toBe('The GA property was removed. Pick another one.')
  })

  it('leaves a plain 404 (e.g. our own "not found") as error', () => {
    expect(classifyConnectionError(new NotFoundException('Connection not found'))).toBe('error')
  })
})

describe('sanitizeErrorMessage', () => {
  it('drops response bodies', () => {
    expect(sanitizeErrorMessage('PostHog API error 500: {"detail":"secret stuff"}')).toBe('PostHog API error 500')
    expect(sanitizeErrorMessage('upstream said <html><body>oops</body></html>')).toBe('upstream said')
  })

  it('redacts tokens and keys', () => {
    const out = sanitizeErrorMessage(
      'Bearer abc.def failed for sk_live_123456 and phx_abcdef, ' +
        'url ?access_token=xyz&x=1 jwt eyJhbGciOi.eyJzdWIi.sig cipher v1:aaaa:bbbb ' +
        'opaque ' + 'A'.repeat(40),
    )
    expect(out).not.toMatch(/abc\.def|sk_live_123456|phx_abcdef|xyz|eyJhbGciOi|v1:aaaa|AAAAAAAA/)
    expect(out).toContain('[redacted]')
  })

  it('keeps UUIDs, collapses whitespace and caps the length', () => {
    const id = '3f1c2a8e-4b6d-4c2e-9a1b-0123456789ab'
    expect(sanitizeErrorMessage(`connection ${id}\n failed`)).toBe(`connection ${id} failed`)
    expect(sanitizeErrorMessage('x '.repeat(300)).length).toBeLessThanOrEqual(200)
  })
})

describe('describeConnectionError', () => {
  it('uses a fixed message for reauth and the upstream detail otherwise', () => {
    expect(describeConnectionError(new IntegrationReauthRequiredException('sentry', 'c1'))).toMatch(/Reconnect/)
    expect(
      describeConnectionError(new IntegrationUpstreamException('google_analytics', 'c1', 'GA Data API error (429): {"a":1}')),
    ).toBe('GA Data API error (429)')
    expect(describeConnectionError(new Error(''))).toBe('The provider returned an error.')
  })
})

function fakeSupabase(result: { error: { code?: string; message: string } | null } = { error: null }) {
  const update = jest.fn()
  const eq = jest.fn().mockResolvedValue(result)
  update.mockReturnValue({ eq })
  const from = jest.fn().mockReturnValue({ update })
  const svc = { getClient: () => ({ from }) } as unknown as SupabaseService
  return { svc, update, eq }
}

describe('ConnectionHealthService', () => {
  it('writes only when the status changes, and last_ok_at at most every 5 minutes', async () => {
    const { svc, update } = fakeSupabase()
    const health = new ConnectionHealthService(svc)
    await health.markOk('c1')
    await health.markOk('c1')
    expect(update).toHaveBeenCalledTimes(1)
    expect(update.mock.calls[0][0]).toMatchObject({ status: 'ok' })

    await health.markError('c1', 'needs_reauth', 'revoked')
    await health.markError('c1', 'needs_reauth', 'revoked')
    expect(update).toHaveBeenCalledTimes(2)
    expect(update.mock.calls[1][0]).toMatchObject({ status: 'needs_reauth', last_error: 'revoked' })

    await health.markOk('c1')
    expect(update).toHaveBeenCalledTimes(3)
  })

  it('classifies and sanitises in markFailure', async () => {
    const { svc, update } = fakeSupabase()
    const health = new ConnectionHealthService(svc)
    await expect(health.markFailure('c1', new PosthogApiError(401, { detail: 'phx_secret' }))).resolves.toBe('needs_reauth')
    expect(update.mock.calls[0][0]).toMatchObject({ status: 'needs_reauth' })
    expect(update.mock.calls[0][0].last_error).toMatch(/didn't accept the API key/)
    expect(update.mock.calls[0][0].last_error).not.toContain('phx_secret')
  })

  it('silently stops writing when the columns are missing', async () => {
    const { svc, update } = fakeSupabase({ error: { code: 'PGRST204', message: 'column missing' } })
    const health = new ConnectionHealthService(svc)
    await expect(health.markOk('c1')).resolves.toBeUndefined()
    await health.markError('c2', 'error', 'x')
    expect(update).toHaveBeenCalledTimes(1)
  })

  it('never throws, even when the client does', async () => {
    const svc = { getClient: () => { throw new Error('down') } } as unknown as SupabaseService
    await expect(new ConnectionHealthService(svc).markOk('c1')).resolves.toBeUndefined()
  })
})
