import {
  CanActivate,
  ExecutionContext,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common'
import { createRemoteJWKSet, decodeProtectedHeader, jwtVerify, type JWTPayload } from 'jose'
import { SupabaseService } from '../supabase/supabase.service'

export interface AuthUser {
  id: string
  email?: string
}

/**
 * Checks the `Authorization: Bearer <Supabase access token>` header.
 *
 * Tokens signed with the project's asymmetric key (ES256/RS256 — current
 * Supabase projects) are verified LOCALLY against its public keys (JWKS,
 * fetched once and cached), so a request costs no call to Supabase Auth.
 * Older HS256 tokens are verified with SUPABASE_JWT_SECRET when set, and
 * otherwise fall back to asking Supabase Auth (`auth.getUser`).
 *
 * Trade-off of local checks: a token stays valid until it expires (one
 * hour by default) even if the user signs out elsewhere — the standard
 * behaviour for JWT sessions.
 */
@Injectable()
export class SupabaseAuthGuard implements CanActivate {
  constructor(private readonly supabaseService: SupabaseService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context
      .switchToHttp()
      .getRequest<{ headers: Record<string, string | undefined>; authUser?: AuthUser }>()
    // Already verified on this request (a guard listed twice, or
    // DataAccessGuard running first). Only server code sets `authUser`.
    if (request.authUser) return true
    const authHeader = request.headers['authorization']

    if (!authHeader?.startsWith('Bearer ')) {
      throw new UnauthorizedException('Missing bearer token')
    }
    request.authUser = await verifyAccessToken(authHeader.slice(7), this.supabaseService)
    return true
  }
}

const logger = new Logger('SupabaseAuth')
let jwks: ReturnType<typeof createRemoteJWKSet> | null = null
let jwksFor: string | null = null

function issuer(): string {
  return `${(process.env.SUPABASE_URL ?? '').replace(/\/+$/, '')}/auth/v1`
}

function remoteKeys() {
  const iss = issuer()
  if (!jwks || jwksFor !== iss) {
    // jose caches the keys and refetches (rate-limited) when it meets an
    // unknown key id — so a Supabase key rotation just works.
    jwks = createRemoteJWKSet(new URL(`${iss}/.well-known/jwks.json`), {
      timeoutDuration: 5000,
      cooldownDuration: 30_000,
      cacheMaxAge: 10 * 60_000,
    })
    jwksFor = iss
  }
  return jwks
}

const invalid = () => new UnauthorizedException('Invalid or expired token')

/** jose error codes that mean the token itself is bad (→ 401). */
const TOKEN_PROBLEMS = new Set([
  'ERR_JWT_EXPIRED',
  'ERR_JWT_CLAIM_VALIDATION_FAILED',
  'ERR_JWT_INVALID',
  'ERR_JWS_INVALID',
  'ERR_JWS_SIGNATURE_VERIFICATION_FAILED',
  'ERR_JOSE_ALG_NOT_ALLOWED',
])

export async function verifyAccessToken(
  token: string,
  supabase: SupabaseService,
): Promise<AuthUser> {
  let alg: string | undefined
  try {
    alg = decodeProtectedHeader(token).alg
  } catch {
    throw invalid()
  }

  const options = { issuer: issuer(), audience: 'authenticated' }
  let payload: JWTPayload
  try {
    if (alg === 'ES256' || alg === 'RS256' || alg === 'EdDSA') {
      ;({ payload } = await jwtVerify(token, remoteKeys(), { ...options, algorithms: [alg] }))
    } else if (alg === 'HS256' && process.env.SUPABASE_JWT_SECRET) {
      const secret = new TextEncoder().encode(process.env.SUPABASE_JWT_SECRET)
      ;({ payload } = await jwtVerify(token, secret, { ...options, algorithms: ['HS256'] }))
    } else if (alg === 'HS256') {
      return await viaSupabaseAuth(token, supabase)
    } else {
      throw invalid()
    }
  } catch (err) {
    if (err instanceof UnauthorizedException) throw err
    const code = (err as { code?: string }).code ?? ''
    if (TOKEN_PROBLEMS.has(code)) throw invalid()
    // Anything else means we couldn't CHECK the token (key endpoint down,
    // timeout, DNS, a key we haven't fetched yet) — don't lock everyone
    // out; ask Supabase Auth for this request.
    logger.warn(`Local token check unavailable (${code || String(err)}) — using Supabase Auth`)
    return viaSupabaseAuth(token, supabase)
  }

  if (typeof payload.sub !== 'string' || !payload.sub || payload.role !== 'authenticated') {
    throw invalid()
  }
  return {
    id: payload.sub,
    email: typeof payload.email === 'string' && payload.email ? payload.email : undefined,
  }
}

async function viaSupabaseAuth(token: string, supabase: SupabaseService): Promise<AuthUser> {
  try {
    const { data, error } = await supabase.getClient().auth.getUser(token)
    if (error || !data.user) throw invalid()
    return { id: data.user.id, email: data.user.email ?? undefined }
  } catch (err) {
    if (err instanceof UnauthorizedException) throw err
    throw invalid()
  }
}
