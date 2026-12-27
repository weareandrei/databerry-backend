import { HttpException } from '@nestjs/common'
import {
  ConnectionNeedsSetupException,
  IntegrationReauthRequiredException,
  IntegrationUpstreamException,
} from '../common/integration-errors'

/**
 * Health of a connection, stored on `connections.status` (see
 * scripts/2026-12-connection-health.sql) and returned by GET /connections.
 *
 *   ok            — the last call to the provider worked.
 *   needs_reauth  — the provider rejected our credentials (401/403,
 *                   `invalid_grant`, revoked token / key). Reconnecting
 *                   (or pasting a new key) is the fix.
 *   needs_setup   — credentials work but the connection isn't configured
 *                   enough to query (GA with no property selected, or a
 *                   GA property / PostHog project that's gone).
 *   error         — anything else (5xx, 429, network, bad response).
 *                   Usually transient; reconnecting doesn't help.
 */
export type ConnectionStatus = 'ok' | 'needs_reauth' | 'needs_setup' | 'error'
export type ConnectionErrorKind = Exclude<ConnectionStatus, 'ok'>

const MAX_MESSAGE_LENGTH = 200
const USER_MESSAGE_MAX_LENGTH = 400

/** HTTP status carried by an error, if any (Nest exceptions + our provider errors). */
function statusOf(err: unknown): number | null {
  if (err instanceof HttpException) return err.getStatus()
  const status = (err as { status?: unknown } | null)?.status
  return typeof status === 'number' ? status : null
}

function rawMessage(err: unknown): string {
  if (err instanceof HttpException) {
    const res = err.getResponse()
    if (res && typeof res === 'object') {
      const detail = (res as { detail?: unknown }).detail
      if (typeof detail === 'string' && detail) return detail
      const message = (res as { message?: unknown }).message
      if (typeof message === 'string' && message) return message
    }
    return err.message
  }
  if (err instanceof Error) return err.message
  return typeof err === 'string' ? err : ''
}

/**
 * Provider errors that already know what went wrong (`PosthogApiError`:
 * `reason` + a `userMessage` sentence the user can act on). Duck-typed so
 * this file doesn't depend on each provider's client.
 */
function reasonOf(err: unknown): string | null {
  const reason = (err as { reason?: unknown } | null)?.reason
  return typeof reason === 'string' ? reason : null
}

function userMessageOf(err: unknown): string | null {
  try {
    const message = (err as { userMessage?: unknown } | null)?.userMessage
    return typeof message === 'string' && message ? message : null
  } catch {
    return null
  }
}

/** Fixed by a new key / more access → reconnect. */
const REAUTH_REASONS = new Set(['invalid_key', 'missing_permission', 'no_project_access'])
/** The key works but points at something gone (deleted project, other region) → pick again. */
const SETUP_REASONS = new Set(['project_not_found'])

const AUTH_MESSAGE =
  /\binvalid_grant\b|\brevoked\b|rejected the credentials|invalid api key|\b(?:HTTP|status|error)[ :]*40[13]\b/i

/**
 * Map a thrown error to the health status it implies. Order matters:
 * the typed exceptions win over the status / message heuristics (GA's
 * "Data API disabled" is a 403 from Google but an upstream problem, and
 * is thrown as `IntegrationUpstreamException`).
 */
export function classifyConnectionError(err: unknown): ConnectionErrorKind {
  if (err instanceof ConnectionNeedsSetupException) return 'needs_setup'
  if (err instanceof IntegrationReauthRequiredException) return 'needs_reauth'
  if (err instanceof IntegrationUpstreamException) return 'error'
  const reason = reasonOf(err)
  if (reason && SETUP_REASONS.has(reason)) return 'needs_setup'
  if (reason && REAUTH_REASONS.has(reason)) return 'needs_reauth'
  const status = statusOf(err)
  if (status === 401 || status === 403) return 'needs_reauth'
  if (AUTH_MESSAGE.test(rawMessage(err))) return 'needs_reauth'
  return 'error'
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Make an error message safe to store in `connections.last_error` and show
 * in the UI: no response bodies (everything from the first `{` / `[` /
 * `<` is cut — that's where JSON / HTML bodies start in our error
 * strings), no secrets (bearer tokens, Stripe / PostHog / webhook keys,
 * JWTs, our `v1:` ciphertexts, `token=` / `secret=` style params, and any
 * other long opaque string), single line, at most 200 chars.
 */
export function sanitizeErrorMessage(message: string, maxLength = MAX_MESSAGE_LENGTH): string {
  let out = String(message ?? '')
  const bodyStart = out.search(/[{[<]/)
  if (bodyStart >= 0) out = out.slice(0, bodyStart)
  out = out
    .replace(/\s+/g, ' ')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(
      /\b(access_token|refresh_token|id_token|client_secret|api_key|apikey|token|secret|password|code)=([^&\s]+)/gi,
      '$1=[redacted]',
    )
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[redacted]')
    .replace(/\bv1:\S+/g, '[redacted]')
    .replace(/\b(?:sk|rk|pk)_(?:live|test)_\w+/g, '[redacted]')
    .replace(/\b(?:phx|phc|whsec|kwh)_\w+/g, '[redacted]')
    .replace(/[A-Za-z0-9_\-+=]{32,}/g, m => (UUID.test(m) ? m : '[redacted]'))
    .trim()
    .replace(/[:\s-]+$/, '')
  if (out.length > maxLength) out = `${out.slice(0, maxLength - 1)}…`
  return out
}

const DEFAULT_MESSAGES: Record<ConnectionErrorKind, string> = {
  needs_reauth: 'The provider rejected our access. Reconnect to restore it.',
  needs_setup: 'This connection needs one more setup step.',
  error: 'The provider returned an error.',
}

/** Short, safe, user-readable description of `err` for `last_error`. */
export function describeConnectionError(err: unknown, kind = classifyConnectionError(err)): string {
  if (err instanceof IntegrationReauthRequiredException) return DEFAULT_MESSAGES.needs_reauth
  // The provider's own sentence beats "PostHog API error 403". Longer cap:
  // it may end with the provider's detail (e.g. the missing scope).
  const userMessage = userMessageOf(err)
  if (userMessage) return sanitizeErrorMessage(userMessage, USER_MESSAGE_MAX_LENGTH) || DEFAULT_MESSAGES[kind]
  return sanitizeErrorMessage(rawMessage(err)) || DEFAULT_MESSAGES[kind]
}
