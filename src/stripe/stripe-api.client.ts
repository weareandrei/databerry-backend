import { Logger, UnauthorizedException } from '@nestjs/common'
import { ConnectionNeedsSetupException } from '../common/integration-errors'

const stripeApiLogger = new Logger('StripeAPI')

/** Attempts per request when Stripe rate-limits us, has a 5xx or the network drops. */
const MAX_ATTEMPTS = 4
/** One Stripe call must answer within this; a hung socket would stall a whole sync. */
const REQUEST_TIMEOUT_MS = 30_000
/** Longest single wait between retries. */
const MAX_RETRY_DELAY_MS = 20_000

/**
 * The key works but its restricted-key permissions don't cover `path`
 * (Stripe answers 403 "does not have the required permissions"). Not a bad
 * key — the user edits the key's permissions in Stripe, nothing to
 * reconnect — so it's recorded as `needs_setup`, not `needs_reauth`.
 * `message` is Stripe's own text (it names the account id, which
 * `resolveAccountFromCredentials` reads back out of it).
 */
export class StripePermissionError extends ConnectionNeedsSetupException {
  /** First path segment, e.g. 'subscriptions', 'invoices', 'checkout'. */
  readonly resource: string

  constructor(path: string, message: string) {
    super('', message)
    this.resource = path.split(/[/?]/)[0]
  }
}

function isPermissionDenied(status: number, message: string): boolean {
  return status === 403 || /required permissions/i.test(message)
}

/** How long to wait before attempt `attempt + 1` (Stripe sends no Retry-After on most 429s). */
export function retryDelayMs(attempt: number, retryAfterHeader: string | null): number {
  const retryAfter = Number(retryAfterHeader)
  if (Number.isFinite(retryAfter) && retryAfter > 0) {
    return Math.min(retryAfter * 1000, MAX_RETRY_DELAY_MS)
  }
  // 1s, 2s, 4s … plus jitter so parallel syncs don't retry in lockstep.
  return Math.min(1000 * 2 ** attempt + Math.floor(Math.random() * 500), MAX_RETRY_DELAY_MS)
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

/**
 * Authenticated HTTP client for a user's Stripe account (manual API key or
 * Connect access token). One instance per credential — never a singleton.
 */
export class StripeApiClient {
  private readonly credentialTag: string

  constructor(private readonly credential: string) {
    this.credentialTag =
      credential.length >= 8
        ? `${credential.slice(0, 8)}…${credential.slice(-4)}`
        : '<short-key>'
  }

  /**
   * GET https://api.stripe.com/v1/{path} with Bearer auth.
   */
  async get(path: string, params?: Record<string, string>): Promise<Record<string, unknown>> {
    const url = new URL(`https://api.stripe.com/v1/${path}`)
    if (params) {
      for (const [key, value] of Object.entries(params)) {
        url.searchParams.set(key, value)
      }
    }

    const paramsTag = params
      ? Object.entries(params)
          .filter(([key]) => key !== 'starting_after')
          .map(([key, value]) => `${key}=${value}`)
          .join('&')
      : ''

    const startedAt = Date.now()
    const response = await this.fetchWithRetry(url.toString(), path)
    const elapsed = Date.now() - startedAt

    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as Record<string, unknown>
      const error = (body?.error ?? {}) as Record<string, unknown>
      const message =
        (error.message as string | undefined) ?? `Stripe API error ${response.status}`
      const code = (error.code as string | undefined) ?? ''
      const type = (error.type as string | undefined) ?? ''
      stripeApiLogger.error(
        `✗ GET /${path}${paramsTag ? `?${paramsTag}` : ''}  key=${this.credentialTag}  status=${response.status}  ` +
          `type=${type}  code=${code}  msg="${message}"  (${elapsed}ms)`,
      )
      if (response.status === 401) throw new UnauthorizedException(message)
      if (isPermissionDenied(response.status, message)) {
        throw new StripePermissionError(path, message)
      }
      throw new Error(`Stripe ${response.status}: ${message}`)
    }

    const body = (await response.json()) as Record<string, unknown>
    const data = body.data
    if (Array.isArray(data)) {
      stripeApiLogger.log(
        `✓ GET /${path}${paramsTag ? `?${paramsTag}` : ''}  key=${this.credentialTag}  ` +
          `items=${data.length}  has_more=${body.has_more === true}  (${elapsed}ms)`,
      )
    } else {
      const id = (body.id as string | undefined) ?? '<no-id>'
      stripeApiLogger.log(
        `✓ GET /${path}${paramsTag ? `?${paramsTag}` : ''}  key=${this.credentialTag}  id=${id}  (${elapsed}ms)`,
      )
    }

    return body
  }

  /**
   * `fetch` with a timeout, retrying rate limits (429), Stripe 5xx and
   * network errors with backoff. Big backfills make thousands of calls in
   * a row; without this one 429 or blip threw the whole sync away.
   * Other 4xx come back at once — retrying them can't help.
   */
  private async fetchWithRetry(url: string, path: string): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      const last = attempt === MAX_ATTEMPTS - 1
      let response: Response
      try {
        response = await fetch(url, {
          headers: { Authorization: `Bearer ${this.credential}` },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        })
      } catch (err) {
        if (last) throw err
        stripeApiLogger.warn(`  ↻ GET /${path} network error (${String(err)}) — retrying`)
        await sleep(retryDelayMs(attempt, null))
        continue
      }
      const retryable = response.status === 429 || response.status >= 500
      if (!retryable || last) return response
      // Stripe says when a retry is pointless (e.g. a 5xx for a bad request).
      if (response.headers.get('stripe-should-retry') === 'false') return response
      stripeApiLogger.warn(`  ↻ GET /${path} status=${response.status} — retrying`)
      await response.body?.cancel().catch(() => {})
      await sleep(retryDelayMs(attempt, response.headers.get('retry-after')))
    }
  }
}

interface StripeChargePage {
  data: { id: string; status: string; amount: number; created: number }[]
  has_more: boolean
}

/** Paginate charges and sum succeeded amounts (cents). */
export async function sumCharges(
  client: StripeApiClient,
  createdGte: number,
  createdLt?: number,
): Promise<string> {
  let total = 0
  let hasMore = true
  let startingAfter: string | undefined

  while (hasMore) {
    const params: Record<string, string> = {
      'created[gte]': String(createdGte),
      limit: '100',
    }
    if (createdLt !== undefined) params['created[lt]'] = String(createdLt)
    if (startingAfter) params.starting_after = startingAfter

    const page = (await client.get('charges', params)) as unknown as StripeChargePage

    for (const charge of page.data) {
      if (charge.status === 'succeeded') total += charge.amount
    }

    hasMore = page.has_more
    if (hasMore && page.data.length > 0) {
      startingAfter = page.data[page.data.length - 1].id
    }
  }

  return String(total)
}

/** Paginate charges and return raw rows. */
export async function fetchChargesSince(
  client: StripeApiClient,
  createdGte: number,
  createdLt?: number,
): Promise<{ created: number; amount: number; status: string }[]> {
  const all: { created: number; amount: number; status: string }[] = []
  let hasMore = true
  let startingAfter: string | undefined

  while (hasMore) {
    const params: Record<string, string> = {
      'created[gte]': String(createdGte),
      limit: '100',
    }
    if (createdLt !== undefined) params['created[lt]'] = String(createdLt)
    if (startingAfter) params.starting_after = startingAfter

    const page = (await client.get('charges', params)) as unknown as StripeChargePage

    for (const charge of page.data) {
      all.push({ created: charge.created, amount: charge.amount, status: charge.status })
    }

    hasMore = page.has_more
    if (hasMore && page.data.length > 0) {
      startingAfter = page.data[page.data.length - 1].id
    }
  }

  return all
}
