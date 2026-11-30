// The service imports the encryption module, which validates the key at import time.
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

import { IntegrationReauthRequiredException, IntegrationUpstreamException } from '../../common/integration-errors'
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { CalendlyOAuthService } = require('./oauth') as typeof import('./oauth')
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { CalendlyOAuthClient, CalendlyOAuthHttpError } = require('../calendly-oauth.client') as typeof import('../calendly-oauth.client')

const EXPIRED = new Date(Date.now() - 60_000).toISOString()
const FRESH = new Date(Date.now() + 3600_000).toISOString()

function row(refresh: string, expires = EXPIRED, access = 'old-access') {
  return { data: { access_token: access, refresh_token: refresh, expires_at: expires, connections: { user_id: 'u1' } }, error: null }
}

function make(reads: ReturnType<typeof row>[], updateResults = [{ error: null as { message: string } | null }]) {
  const repo = {
    findWithUserJoin: jest.fn(),
    updateTokens: jest.fn(),
  }
  for (const r of reads) repo.findWithUserJoin.mockResolvedValueOnce(r)
  for (const u of updateResults) repo.updateTokens.mockResolvedValueOnce(u)
  const health = { markOk: jest.fn(), markFailure: jest.fn() }
  const svc = new CalendlyOAuthService({} as never, health as never, repo as never, {} as never)
  return { svc, repo, health }
}

afterEach(() => jest.restoreAllMocks())

describe('CalendlyOAuthService.ensureFreshToken', () => {
  it('shares one refresh between concurrent callers', async () => {
    const refresh = jest
      .spyOn(CalendlyOAuthClient.prototype, 'refreshAccessToken')
      .mockResolvedValue({ access_token: 'new-access', refresh_token: 'r2', expires_in: 7200 })
    const { svc, repo } = make([row('r1')])
    const tokens = await Promise.all([svc.ensureFreshToken('c1'), svc.ensureFreshToken('c1'), svc.ensureFreshToken('c1')])
    expect(tokens).toEqual(['new-access', 'new-access', 'new-access'])
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(repo.findWithUserJoin).toHaveBeenCalledTimes(1)
    expect(repo.updateTokens).toHaveBeenCalledTimes(1)
  })

  it('uses the token another instance rotated instead of declaring needs-reauth', async () => {
    jest
      .spyOn(CalendlyOAuthClient.prototype, 'refreshAccessToken')
      .mockRejectedValue(new CalendlyOAuthHttpError('token refresh', 400, '{"error":"invalid_grant"}'))
    const { svc, health } = make([row('r1'), row('r2', FRESH, 'rotated-access')])
    await expect(svc.ensureFreshToken('c1')).resolves.toBe('rotated-access')
    expect(health.markFailure).not.toHaveBeenCalled()
  })

  it('declares needs-reauth when the stored token did not change', async () => {
    jest
      .spyOn(CalendlyOAuthClient.prototype, 'refreshAccessToken')
      .mockRejectedValue(new CalendlyOAuthHttpError('token refresh', 400, '{"error":"invalid_grant"}'))
    const { svc, health } = make([row('r1'), row('r1')])
    await expect(svc.ensureFreshToken('c1')).rejects.toBeInstanceOf(IntegrationReauthRequiredException)
    expect(health.markFailure).toHaveBeenCalledTimes(1)
  })

  it('throws when the rotated refresh token cannot be stored', async () => {
    jest
      .spyOn(CalendlyOAuthClient.prototype, 'refreshAccessToken')
      .mockResolvedValue({ access_token: 'new-access', refresh_token: 'r2', expires_in: 7200 })
    const { svc, repo } = make([row('r1')], [{ error: { message: 'db down' } }, { error: { message: 'db down' } }])
    await expect(svc.ensureFreshToken('c1')).rejects.toBeInstanceOf(IntegrationUpstreamException)
    expect(repo.updateTokens).toHaveBeenCalledTimes(2)
  })
})
