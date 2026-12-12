import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { UnauthorizedException } from '@nestjs/common'
import { exportJWK, generateKeyPair, SignJWT, type KeyLike } from 'jose'
import type { SupabaseService } from '../supabase/supabase.service'
import { verifyAccessToken } from './supabase-auth.guard'

/**
 * Local verification against a real JWKS endpoint (a tiny HTTP server
 * standing in for `<SUPABASE_URL>/auth/v1/.well-known/jwks.json`).
 */
describe('verifyAccessToken', () => {
  let server: Server
  let baseUrl: string
  let privateKey: KeyLike
  let otherKey: KeyLike
  const saved = { ...process.env }
  const getUser = jest.fn()
  const supabase = { getClient: () => ({ auth: { getUser } }) } as unknown as SupabaseService

  beforeAll(async () => {
    const pair = await generateKeyPair('ES256')
    privateKey = pair.privateKey
    otherKey = (await generateKeyPair('ES256')).privateKey
    const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'ES256', use: 'sig' }
    server = createServer((req, res) => {
      if (req.url === '/auth/v1/.well-known/jwks.json') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ keys: [jwk] }))
      } else {
        res.writeHead(404).end()
      }
    })
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    process.env = { ...saved }
    await new Promise(r => server.close(r))
  })

  beforeEach(() => {
    process.env.SUPABASE_URL = baseUrl
    delete process.env.SUPABASE_JWT_SECRET
    getUser.mockReset()
  })

  const sign = (
    claims: Record<string, unknown> = {},
    { key = privateKey, iss = `${baseUrl}/auth/v1`, aud = 'authenticated', exp = '1h' } = {},
  ) =>
    new SignJWT({ role: 'authenticated', email: 'a@b.co', ...claims })
      .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
      .setSubject('11111111-1111-4111-8111-111111111111')
      .setIssuer(iss)
      .setAudience(aud)
      .setIssuedAt()
      .setExpirationTime(exp)
      .sign(key)

  it('accepts a valid token without calling Supabase', async () => {
    await expect(verifyAccessToken(await sign(), supabase)).resolves.toEqual({
      id: '11111111-1111-4111-8111-111111111111',
      email: 'a@b.co',
    })
    expect(getUser).not.toHaveBeenCalled()
  })

  it.each([
    ['expired', () => sign({}, { exp: '-1m' })],
    ['wrong issuer', () => sign({}, { iss: 'https://evil.example/auth/v1' })],
    ['wrong audience', () => sign({}, { aud: 'anon' })],
    ['signed by another key', () => sign({}, { key: otherKey })],
    ['anonymous role', () => sign({ role: 'anon' })],
  ])('rejects a token that is %s', async (_, make) => {
    await expect(verifyAccessToken(await make(), supabase)).rejects.toBeInstanceOf(
      UnauthorizedException,
    )
    expect(getUser).not.toHaveBeenCalled()
  })

  it('rejects garbage', async () => {
    await expect(verifyAccessToken('not.a.jwt', supabase)).rejects.toBeInstanceOf(
      UnauthorizedException,
    )
  })

  it('falls back to Supabase Auth for legacy HS256 tokens without a secret', async () => {
    const legacy = await new SignJWT({ role: 'authenticated' })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject('u1')
      .sign(new TextEncoder().encode('legacy-secret'))
    getUser.mockResolvedValue({ data: { user: { id: 'u1', email: 'x@y.z' } }, error: null })
    await expect(verifyAccessToken(legacy, supabase)).resolves.toEqual({ id: 'u1', email: 'x@y.z' })
  })

  it('verifies HS256 locally when SUPABASE_JWT_SECRET is set', async () => {
    process.env.SUPABASE_JWT_SECRET = 'legacy-secret'
    const legacy = await new SignJWT({ role: 'authenticated' })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject('u1')
      .setIssuer(`${baseUrl}/auth/v1`)
      .setAudience('authenticated')
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode('legacy-secret'))
    await expect(verifyAccessToken(legacy, supabase)).resolves.toEqual({
      id: 'u1',
      email: undefined,
    })
    expect(getUser).not.toHaveBeenCalled()
  })

  it('falls back to Supabase Auth when the key endpoint is unreachable', async () => {
    process.env.SUPABASE_URL = 'http://127.0.0.1:9' // nothing listens here
    const token = await sign({}, { iss: 'http://127.0.0.1:9/auth/v1' })
    getUser.mockResolvedValue({ data: { user: { id: 'u2' } }, error: null })
    await expect(verifyAccessToken(token, supabase)).resolves.toEqual({
      id: 'u2',
      email: undefined,
    })
    expect(getUser).toHaveBeenCalledTimes(1)
  })
})
