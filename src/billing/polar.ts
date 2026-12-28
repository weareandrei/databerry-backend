import { createPolar, webhooks } from '@polar-sh/sdk/2026-10'

/**
 * Polar (polar.sh, merchant of record) — what users pay Databerry with.
 * Pinned to API version 2026-10 through the SDK's versioned entry point.
 *
 * Env:
 *   POLAR_ACCESS_TOKEN   organization access token
 *   POLAR_WEBHOOK_SECRET signing secret of the /billing/webhook endpoint
 *   POLAR_SERVER         'sandbox' | 'production' (default production)
 */
export type PolarClient = ReturnType<typeof createPolar>
export type PolarSubscription = Awaited<ReturnType<PolarClient['subscriptions']['get']>>
export type PolarWebhookPayload = webhooks.WebhookPayload

export function polarEnvironment(env: NodeJS.ProcessEnv = process.env): 'sandbox' | 'production' {
  return env.POLAR_SERVER?.trim() === 'sandbox' ? 'sandbox' : 'production'
}

/** The access token; `POLAR_API_KEY` is accepted as another name for it. */
export function polarAccessToken(env: NodeJS.ProcessEnv = process.env): string | null {
  return env.POLAR_ACCESS_TOKEN?.trim() || env.POLAR_API_KEY?.trim() || null
}

/** A Polar client, or null when POLAR_ACCESS_TOKEN isn't set. */
export function createPolarClient(env: NodeJS.ProcessEnv = process.env): PolarClient | null {
  const accessToken = polarAccessToken(env)
  if (!accessToken) return null
  return createPolar({
    accessToken,
    environment: polarEnvironment(env),
    timeout: 20,
    // We never send usage events; don't start the event buffer.
    eventQueue: null,
  })
}

export const validatePolarEvent = webhooks.validateEvent
export const PolarWebhookVerificationError = webhooks.PolarWebhookVerificationError
export const PolarWebhookUnknownTypeError = webhooks.PolarWebhookUnknownTypeError

/** HTTP status of a Polar API error (`PolarClientError.statusCode`), else null. */
export function polarStatus(err: unknown): number | null {
  const code = (err as { statusCode?: unknown } | null)?.statusCode
  return typeof code === 'number' ? code : null
}

/** Polar's error detail, for a 4xx we show the user. */
export function polarErrorMessage(err: unknown): string | null {
  const detail = (err as { error?: { detail?: unknown } } | null)?.error?.detail
  if (typeof detail === 'string' && detail.trim()) return detail
  return null
}
