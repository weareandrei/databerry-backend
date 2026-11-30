import {
  Injectable,
  Logger,
  BadRequestException,
  InternalServerErrorException,
} from '@nestjs/common'
import { ConnectionsRepository } from '../../connections/connections.repository'
import { StripeBackfillService } from '../sync/backfill.service'
import { StripeApiClient } from '../stripe-api.client'
import { randomBytes } from 'crypto'
import { encryptForUser } from '../../common/crypto/encryption'
import { isMissingTableError, warnOnce } from '../../common/schema-compat'
import { ConnectionHealthService } from '../../connections/connection-health.service'
import {
  contextFromStateRow,
  EMPTY_OAUTH_CONTEXT,
  OAuthContextService,
  type OAuthContext,
} from '../../connections/oauth-context'

/**
 * Reason codes shared with the frontend `useOAuthCallback` hook —
 * see `frontend/hooks/useOAuthCallback.ts`'s REASONS map. The
 * controller catches an `OAuthCallbackError` and forwards the code
 * via `?stripe=error&reason=<code>` so the frontend can show a
 * tailored message. Same enum used for Calendly / Google Analytics
 * to keep the message map per-provider but the wire codes uniform.
 */
export type OAuthFailureReason =
  | 'cancelled'
  | 'state_invalid'
  | 'token_exchange'
  | 'client_mode_mismatch'
  | 'account_resolve'
  | 'credentials_save'
  | 'unknown'

export class OAuthCallbackError extends Error {
  /** The flow's `returnTo`, once the state has been resolved. */
  returnTo: string | null = null

  constructor(
    public readonly reason: OAuthFailureReason,
    message: string,
  ) {
    super(message)
    this.name = 'OAuthCallbackError'
  }
}

export interface StripeOAuthResult {
  connectionId: string
  returnTo: string | null
  /** True when an existing connection got new credentials instead of a new one being created. */
  reconnected: boolean
  /** True when the product picker should be shown (new connection, or a different Stripe account). */
  pickProducts: boolean
}

const STATE_TABLE = 'stripe_oauth_state'


@Injectable()
export class StripeOAuthService {
  private readonly logger = new Logger(StripeOAuthService.name)

  constructor(
    private readonly connectionsRepository: ConnectionsRepository,
    private readonly backfillService: StripeBackfillService,
    private readonly oauthContext: OAuthContextService,
    private readonly health: ConnectionHealthService,
  ) {}

  async getOAuthUrl(userId: string, ctx: OAuthContext = EMPTY_OAUTH_CONTEXT): Promise<string> {
    const clientId = process.env.STRIPE_CLIENT_ID
    if (!clientId) throw new InternalServerErrorException('STRIPE_CLIENT_ID not set')

    const backendUrl =
      process.env.WEBHOOK_BASE_URL ?? `http://localhost:${process.env.PORT ?? 3008}`
    const redirectUri = `${backendUrl}/stripe/oauth/callback`

    // A random, single-use state stored server-side (like the other
    // providers). Until scripts/2026-12-oauth-context.sql creates
    // `stripe_oauth_state`, fall back to the legacy state — the
    // base64-encoded user id — and drop the context.
    let state = randomBytes(16).toString('hex')
    const { error } = await this.oauthContext.insertState(STATE_TABLE, { state, user_id: userId }, ctx)
    if (error) {
      if (!isMissingTableError(error)) {
        this.logger.error(`Failed to store Stripe OAuth state for user ${userId}: ${error.message}`)
        throw new Error('Failed to store OAuth state: ' + error.message)
      }
      warnOnce(
        this.logger,
        'stripe_oauth_state',
        `${STATE_TABLE} is missing — Stripe OAuth uses the legacy user-id state and ignores ` +
          'projectId / reconnect / returnTo. Apply scripts/2026-12-oauth-context.sql.',
      )
      state = Buffer.from(userId).toString('base64')
    }

    const params = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      scope: 'read_write',
      redirect_uri: redirectUri,
      state,
    })

    this.logger.log(`\n  ► getOAuthUrl\n  userId      : ${userId}\n  redirectUri : ${redirectUri}`)
    return `https://connect.stripe.com/oauth/authorize?${params.toString()}`
  }

  /**
   * Resolve a callback's `state` to the user + flow context, consuming the
   * stored row. Legacy base64-user-id states are accepted only while the
   * state table doesn't exist (otherwise anyone could forge one for any
   * user id).
   */
  async resolveState(state: string | undefined): Promise<{ userId: string; ctx: OAuthContext }> {
    if (!state) throw new OAuthCallbackError('state_invalid', 'Missing state parameter')
    const { data, error } = await this.connectionsRepository.findStripeOAuthState(state)
    if (error && isMissingTableError(error)) {
      const userId = Buffer.from(state, 'base64').toString('utf8')
      if (!/^[0-9a-f-]{36}$/i.test(userId)) {
        throw new OAuthCallbackError('state_invalid', 'Invalid state parameter')
      }
      return { userId, ctx: EMPTY_OAUTH_CONTEXT }
    }
    if (error || !data) {
      this.logger.warn(`Stripe OAuth state not found (state=${state})`)
      throw new OAuthCallbackError('state_invalid', 'Invalid state parameter')
    }
    await this.connectionsRepository.deleteStripeOAuthState(state)
    return { userId: data.user_id as string, ctx: contextFromStateRow(data) }
  }

  /** `returnTo` for a callback with `?error=` (consumes the state). */
  async returnToForState(state: string | undefined): Promise<string | null> {
    try {
      return (await this.resolveState(state)).ctx.returnTo
    } catch {
      return null
    }
  }

  async handleOAuthCallback(code: string, state: string): Promise<StripeOAuthResult> {
    const { userId, ctx } = await this.resolveState(state)
    try {
      return await this.completeOAuth(code, userId, ctx)
    } catch (err) {
      const wrapped =
        err instanceof OAuthCallbackError
          ? err
          : new OAuthCallbackError('unknown', err instanceof Error ? err.message : String(err))
      wrapped.returnTo = ctx.returnTo
      throw wrapped
    }
  }

  private async completeOAuth(
    code: string,
    userId: string,
    ctx: OAuthContext,
  ): Promise<StripeOAuthResult> {
    this.logger.log(`\n  ► handleOAuthCallback\n  userId : ${userId}`)

    const secretKey = process.env.STRIPE_SECRET_KEY
    if (!secretKey) throw new InternalServerErrorException('STRIPE_SECRET_KEY not set')

    const tokenRes = await fetch('https://connect.stripe.com/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_secret: secretKey,
        code,
        grant_type: 'authorization_code',
      }),
    })

    const tokenData = (await tokenRes.json()) as Record<string, unknown>

    if (!tokenRes.ok || tokenData.error) {
      // Detect the canonical "your client_id and secret are in different
      // modes" failure. Stripe returns `invalid_grant` with exactly this
      // message when the `client_id` used during /authorize was issued
      // for a different mode (test vs live) than the secret key used
      // here. The Stripe Connect dashboard shows TWO `client_id`s side
      // by side — one per mode — and it's surprisingly easy to grab the
      // wrong one. The cross-mode failure looks identical to a "real"
      // OAuth issue in the upstream response, so without this
      // detection the user has no way to know what's wrong.
      const errorDescription = String(tokenData.error_description ?? '')
      const isClientModeMismatch =
        tokenData.error === 'invalid_grant' &&
        /authorization code provided does not belong to you/i.test(errorDescription)

      if (isClientModeMismatch) {
        const clientId = process.env.STRIPE_CLIENT_ID ?? ''
        const secretPrefix = secretKey.slice(0, 8)
        this.logger.error(
          `  ✗ Stripe OAuth: STRIPE_CLIENT_ID and STRIPE_SECRET_KEY appear to be in different modes\n` +
            `  client_id=${clientId}  secret_prefix=${secretPrefix}…\n` +
            `  → check the Connect settings page in Stripe — there's one client_id per mode (test/live), ` +
            `the secret key MUST match the mode of the client_id`,
        )
        throw new OAuthCallbackError(
          'client_mode_mismatch',
          'STRIPE_CLIENT_ID and STRIPE_SECRET_KEY are in different modes (test vs live)',
        )
      }

      this.logger.error(`  ✗ Stripe OAuth token exchange failed\n  ${JSON.stringify(tokenData)}`)
      throw new OAuthCallbackError('token_exchange', 'Stripe OAuth token exchange failed')
    }

    const stripeAccountId = tokenData.stripe_user_id as string
    const accessToken = tokenData.access_token as string
    const refreshToken = tokenData.refresh_token as string | undefined
    const scope = tokenData.scope as string | undefined

    this.logger.log(`  → stripe_account_id : ${stripeAccountId}`)

    // Discover account metadata BEFORE writing anything. The connections_stripe
    // row FKs into `stripe_accounts.id`, so the parent row must exist before
    // we insert credentials. Doing the /v1/account call up-front also lets a
    // bad token fail cleanly before we've written half a connection.
    //
    // We use the just-received access token (which is account-scoped) rather
    // than the platform key so /v1/account returns the connected account's
    // row, not the platform's.
    let accountRow: Awaited<ReturnType<StripeBackfillService['resolveAccountFromCredentials']>>
    try {
      accountRow = await this.backfillService.resolveAccountFromCredentials(
        new StripeApiClient(accessToken),
        accessToken,
      )
    } catch (err) {
      this.logger.error(
        `  ✗ /v1/account failed for ${stripeAccountId}: ${String(err)} — aborting OAuth flow`,
      )
      throw new OAuthCallbackError(
        'account_resolve',
        'Failed to resolve Stripe account',
      )
    }

    await this.backfillService.upsertAccountRow(accountRow)

    const credentials = {
      stripe_account_id: stripeAccountId,
      access_token: encryptForUser(accessToken, userId),
      refresh_token: refreshToken ? encryptForUser(refreshToken, userId) : null,
      scope: scope ?? null,
    }

    const reconnectId = await this.oauthContext.reconnectTarget(ctx, userId, 'stripe')
    if (reconnectId) {
      // Reconnect in place — same connection id, so views and the product
      // filter keep working. A different Stripe account invalidates the
      // product filter (its ids belong to the old account).
      const { data: current } = await this.connectionsRepository.findCredentialContext(
        reconnectId,
        'connections_stripe',
      )
      const accountChanged = !!current && current.stripe_account_id !== stripeAccountId
      const { error } = await this.oauthContext.replaceCredentials('connections_stripe', reconnectId, {
        ...credentials,
        ...(accountChanged ? { tracked_product_ids: [] } : {}),
      })
      if (error) {
        this.logger.error(`  ✗ Failed to replace connections_stripe\n  ${error.message}`)
        throw new OAuthCallbackError('credentials_save', error.message)
      }
      this.health.forget(reconnectId)
      await this.health.markOk(reconnectId)
      this.backfillService.kickBackfillOnConnect(accountRow.id)
      this.logger.log(`  ✓ Stripe connection reconnected\n  connection_id : ${reconnectId}`)
      return {
        connectionId: reconnectId,
        returnTo: ctx.returnTo,
        reconnected: true,
        pickProducts: accountChanged || !current,
      }
    }

    const { data: connection, error: connError } = await this.connectionsRepository.insert({
      name: 'Stripe',
      type: 'stripe',
      user_id: userId,
      // The project the flow was started from (null → Common).
      project_id: ctx.projectId,
    })

    if (connError) {
      this.logger.error(`  ✗ Failed to insert connection\n  ${connError.message}`)
      throw new OAuthCallbackError('credentials_save', connError.message)
    }

    const { error: stripeError } = await this.connectionsRepository.insertOAuthCredential({
      connection_id: connection.id,
      ...credentials,
    })

    if (stripeError) {
      await this.connectionsRepository.deleteById(connection.id)
      this.logger.error(`  ✗ Failed to insert connections_stripe\n  ${stripeError.message}`)
      throw new OAuthCallbackError('credentials_save', stripeError.message)
    }

    // Credentials are now in place — safe to kick the fire-and-forget backfill.
    // For first-time accounts this runs the full 90-day backfill; for
    // accounts already linked via another connection (same `stripe_account_id`)
    // it gap-fills from `last_synced_at` to now so the user immediately
    // sees anything that's happened since the last sync.
    this.backfillService.kickBackfillOnConnect(accountRow.id)

    this.logger.log(`  ✓ Stripe connection created\n  connection_id : ${connection.id}`)
    return { connectionId: connection.id, returnTo: ctx.returnTo, reconnected: false, pickProducts: true }
  }
}
