import { HttpException, Injectable, Logger, NotFoundException } from '@nestjs/common'
import { createHash, randomBytes } from 'crypto'
import { ConnectionsRepository } from '../../connections/connections.repository'
import { ConnectionHealthService } from '../../connections/connection-health.service'
import {
  ConnectionMissingException,
  IntegrationReauthRequiredException,
  IntegrationUpstreamException,
} from '../../common/integration-errors'
import {
  buildOAuthRedirect,
  contextFromStateRow,
  EMPTY_OAUTH_CONTEXT,
  OAuthContextService,
  type OAuthContext,
} from '../../connections/oauth-context'
import {
  decryptForUser,
  encryptForUser,
  isEncrypted,
} from '../../common/crypto/encryption'
import { fmtFailure } from '../../common/log-helpers'
import { CalendlyRepository } from './calendly.repository'
import { isRejectedGrantStatus, SingleFlight } from '../../common/single-flight'
import { CalendlyApiClient } from '../calendly-api.client'
import { CalendlyOAuthClient, CalendlyOAuthHttpError } from '../calendly-oauth.client'

interface StoredTokens {
  userId: string
  accessToken: string
  refreshToken: string
  expiresAt: Date
}

/** Access token still good for more than 5 minutes. */
function isFresh(expiresAt: Date): boolean {
  return expiresAt.getTime() > Date.now() + 5 * 60 * 1000
}

@Injectable()
export class CalendlyOAuthService {
  private readonly logger = new Logger(CalendlyOAuthService.name)
  /** One refresh per connection at a time (see `ensureFreshToken`). */
  private readonly refreshes = new SingleFlight<string>()

  readonly clientId = process.env.CALENDLY_CLIENT_ID!
  readonly clientSecret = process.env.CALENDLY_CLIENT_SECRET!
  readonly redirectUri = `${process.env.WEBHOOK_BASE_URL ?? 'http://localhost:3001'}/calendly/oauth/callback`
  readonly authBase = 'https://auth.calendly.com'

  constructor(
    private readonly connectionsRepository: ConnectionsRepository,
    private readonly health: ConnectionHealthService,
    private readonly calendlyRepository: CalendlyRepository,
    private readonly oauthContext: OAuthContextService,
  ) {}

  async getOAuthUrl(userId: string, ctx: OAuthContext = EMPTY_OAUTH_CONTEXT): Promise<string> {
    const codeVerifier = randomBytes(32).toString('base64url')
    const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url')
    const state = randomBytes(16).toString('hex')

    const { error } = await this.oauthContext.insertState(
      'calendly_oauth_state',
      { state, user_id: userId, code_verifier: codeVerifier },
      ctx,
    )

    if (error) {
      this.logger.error(
        `Failed to store Calendly OAuth state for user ${userId}: ${error.message}`,
      )
      throw new Error('Failed to store OAuth state: ' + error.message)
    }

    const url = new URL(`${this.authBase}/oauth/authorize`)
    url.searchParams.set('response_type', 'code')
    url.searchParams.set('client_id', this.clientId)
    url.searchParams.set('redirect_uri', this.redirectUri)
    url.searchParams.set('code_challenge', codeChallenge)
    url.searchParams.set('code_challenge_method', 'S256')
    url.searchParams.set('state', state)

    return url.toString()
  }

  /** Redirect for a callback with `?error=`; honours the flow's `returnTo`. */
  async errorRedirectForState(state: string | undefined, reason: string): Promise<string> {
    let ctx = EMPTY_OAUTH_CONTEXT
    if (state) {
      const { data } = await this.calendlyRepository.findOAuthStateByState(state)
      ctx = contextFromStateRow(data)
      if (data) await this.calendlyRepository.deleteOAuthStateByState(state)
    }
    return buildOAuthRedirect(ctx.returnTo, { calendly: 'error', reason })
  }

  async handleOAuthCallback(code: string, state: string): Promise<string> {
    const { data: stateRow } = await this.calendlyRepository.findOAuthStateByState(state)

    if (!stateRow) {
      this.logger.warn(`Calendly OAuth state not found (state=${state})`)
      return buildOAuthRedirect(null, { calendly: 'error', reason: 'state_invalid' })
    }

    const userId = stateRow.user_id as string
    const codeVerifier = stateRow.code_verifier as string
    const ctx = contextFromStateRow(stateRow)
    // Wire shape `?calendly=error&reason=<code>`; reason codes match
    // `OAuthFailureReason` from `stripe/connection/oauth.ts`.
    const errorRedirect = (reason: string) =>
      buildOAuthRedirect(ctx.returnTo, { calendly: 'error', reason })

    try {
      const oauthClient = new CalendlyOAuthClient(this.clientId, this.clientSecret)
      let tokens: { access_token: string; refresh_token: string; expires_in: number }
      try {
        tokens = await oauthClient.exchangeAuthorizationCode(code, codeVerifier, this.redirectUri)
      } catch (err) {
        if (err instanceof CalendlyOAuthHttpError) {
          this.logger.error('Calendly token exchange failed', {
            status: err.status,
            body: err.body.slice(0, 200),
          })
        } else {
          this.logger.error('Calendly token exchange failed', err)
        }
        return errorRedirect('token_exchange')
      }

      const expiresAt = new Date(Date.now() + tokens.expires_in * 1000).toISOString()

      let me: { uri: string; current_organization: string }
      try {
        me = await new CalendlyApiClient(tokens.access_token, 'oauth-callback').getMe()
      } catch (err) {
        this.logger.error(fmtFailure('Calendly /users/me', err, { userId }))
        return errorRedirect('account_resolve')
      }

      // Encrypt OAuth tokens with the per-user envelope before write —
      // see `common/crypto/encryption.ts` for the algorithm rationale.
      // `userId` is in scope from the OAuth state row above.
      const credentials = {
        access_token: encryptForUser(tokens.access_token, userId),
        refresh_token: encryptForUser(tokens.refresh_token, userId),
        expires_at: expiresAt,
        user_uri: me.uri,
        organization_uri: me.current_organization,
      }

      const reconnectId = await this.oauthContext.reconnectTarget(ctx, userId, 'calendly')
      let connectionId: string
      if (reconnectId) {
        // Reconnect in place — same connection id, so its views keep working.
        const { error } = await this.oauthContext.replaceCredentials(
          'connections_calendly',
          reconnectId,
          credentials,
        )
        if (error) {
          this.logger.error(
            `Calendly: failed to replace credentials for connection ${reconnectId}: ${error.message}`,
          )
          return errorRedirect('credentials_save')
        }
        connectionId = reconnectId
      } else {
        const { data: conn, error: connErr } = await this.connectionsRepository.insert({
          name: 'Calendly',
          type: 'calendly',
          user_id: userId,
          project_id: ctx.projectId,
        })

        if (connErr) {
          this.logger.error(
            `Calendly: failed to create connection row for user ${userId}: ${connErr.message}`,
          )
          return errorRedirect('credentials_save')
        }

        const { error: credErr } = await this.calendlyRepository.insert({
          connection_id: conn.id,
          ...credentials,
        })

        if (credErr) {
          this.logger.error(
            `Calendly: failed to insert credentials for connection ${conn.id}: ${credErr.message}`,
          )
          // Roll back the parent row so we don't leave an orphan
          // `connections` record with no creds.
          await this.connectionsRepository.deleteById(conn.id)
          return errorRedirect('credentials_save')
        }
        connectionId = conn.id as string
      }

      this.health.forget(connectionId)
      await this.health.markOk(connectionId)
      this.logger.log(`Calendly ${reconnectId ? 'reconnected' : 'connected'} for user ${userId}`)
      return buildOAuthRedirect(ctx.returnTo, {
        calendly: 'connected',
        connectionId,
        reconnected: reconnectId ? '1' : null,
      })
    } finally {
      await this.calendlyRepository.deleteOAuthStateByState(state)
    }
  }

  /**
   * A valid access token for the connection, refreshing it when it's
   * within 5 minutes of expiry.
   *
   * Calendly rotates the refresh token on every refresh, so:
   *   - concurrent callers in this process share ONE refresh (single
   *     flight) — a second refresh would present the already-consumed
   *     token and fail as if access had been revoked;
   *   - when Calendly rejects the grant, the row is re-read once: if
   *     another instance rotated the token meanwhile we use (or refresh
   *     with) the new one instead of declaring "needs reauth";
   *   - the rotated token MUST be stored — if that write fails we throw
   *     (the old refresh token is already dead).
   */
  ensureFreshToken(connectionId: string): Promise<string> {
    return this.refreshes.run(connectionId, () => this.freshToken(connectionId))
  }

  private async freshToken(connectionId: string): Promise<string> {
    const creds = await this.readCredentials(connectionId)
    if (isFresh(creds.expiresAt)) return creds.accessToken

    try {
      return await this.refresh(connectionId, creds)
    } catch (err) {
      if (!(err instanceof CalendlyOAuthHttpError) || !isRejectedGrantStatus(err.status)) {
        throw await this.refreshError(connectionId, err)
      }
      const latest = await this.readCredentials(connectionId)
      if (latest.refreshToken === creds.refreshToken) throw await this.refreshError(connectionId, err)
      this.logger.log(`Calendly refresh token for ${connectionId} was rotated elsewhere — using the new one`)
      if (isFresh(latest.expiresAt)) {
        await this.health.markOk(connectionId)
        return latest.accessToken
      }
      try {
        return await this.refresh(connectionId, latest)
      } catch (retryErr) {
        throw await this.refreshError(connectionId, retryErr)
      }
    }
  }

  /** Decrypted credentials for the connection (404 when missing). */
  private async readCredentials(connectionId: string): Promise<StoredTokens> {
    // Pull `user_id` alongside the credentials — needed to derive the
    // per-user decryption key. See GA `ensureFreshToken` for the same
    // pattern.
    const { data, error } = await this.calendlyRepository.findWithUserJoin(connectionId)

    if (error) {
      this.logger.error(
        `Calendly credentials lookup errored for connection ${connectionId}: ` +
          `code=${error.code ?? '?'} message=${error.message} details=${error.details ?? ''} hint=${error.hint ?? ''}`,
      )
      throw new NotFoundException('Calendly credentials lookup failed')
    }
    if (!data) {
      this.logger.warn(`Calendly credentials row missing for connection ${connectionId}`)
      throw new NotFoundException('Calendly credentials not found')
    }

    const userId = (
      Array.isArray(data.connections) ? data.connections[0] : data.connections
    )?.user_id as string | undefined
    if (!userId) {
      this.logger.error(`Calendly credentials orphaned (no user_id) for connection ${connectionId}`)
      throw new NotFoundException('Calendly credentials not found')
    }

    // Decrypt with plaintext fallback for pre-migration rows.
    const accessTokenRaw = data.access_token as string
    const refreshTokenRaw = data.refresh_token as string
    return {
      userId,
      accessToken: isEncrypted(accessTokenRaw) ? decryptForUser(accessTokenRaw, userId) : accessTokenRaw,
      refreshToken: isEncrypted(refreshTokenRaw)
        ? decryptForUser(refreshTokenRaw, userId)
        : refreshTokenRaw,
      expiresAt: new Date(data.expires_at as string),
    }
  }

  /** Refresh with `creds.refreshToken` and store the rotated pair. Throws the raw client error. */
  private async refresh(connectionId: string, creds: StoredTokens): Promise<string> {
    this.logger.log(`Refreshing Calendly token for connection ${connectionId}`)
    const tokens = await new CalendlyOAuthClient(this.clientId, this.clientSecret).refreshAccessToken(
      creds.refreshToken,
    )
    const newExpiresAt = new Date(Date.now() + tokens.expires_in * 1000).toISOString()

    // Calendly *rotates* refresh tokens on each successful refresh, so we
    // must persist the new one — unlike Google, which reuses the original.
    // Re-encrypt both with the per-user envelope.
    const row = {
      access_token: encryptForUser(tokens.access_token, creds.userId),
      refresh_token: encryptForUser(tokens.refresh_token, creds.userId),
      expires_at: newExpiresAt,
    }
    let { error } = await this.calendlyRepository.updateTokens(connectionId, row)
    if (error) ({ error } = await this.calendlyRepository.updateTokens(connectionId, row))
    if (error) {
      this.logger.error(
        `Calendly: ROTATED REFRESH TOKEN NOT STORED for connection ${connectionId} — the old one is ` +
          `already consumed, so the user will have to reconnect: ${error.message}`,
      )
      throw new IntegrationUpstreamException(
        'calendly',
        connectionId,
        "Couldn't save the refreshed Calendly credentials",
      )
    }

    await this.health.markOk(connectionId)
    return tokens.access_token
  }

  /**
   * Map a refresh failure to the exception callers get (5xx / network →
   * upstream, other HTTP failures → needs reauth) and record it on health.
   */
  private async refreshError(connectionId: string, err: unknown): Promise<Error> {
    if (err instanceof HttpException) return this.refreshFailed(connectionId, err)
    if (err instanceof CalendlyOAuthHttpError) {
      const detail = err.body
      if (err.status >= 500) {
        this.logger.warn(
          `Calendly refresh upstream error (${err.status}) for ${connectionId}: ${detail.slice(0, 200)}`,
        )
        return this.refreshFailed(
          connectionId,
          new IntegrationUpstreamException(
            'calendly',
            connectionId,
            `Calendly token endpoint returned ${err.status}`,
          ),
        )
      }
      this.logger.warn(
        `Calendly refresh failed for connection ${connectionId} (${err.status}): ${detail.slice(0, 200)}`,
      )
      return this.refreshFailed(
        connectionId,
        new IntegrationReauthRequiredException('calendly', connectionId),
      )
    }
    this.logger.warn(`Calendly refresh network error for ${connectionId}: ${String(err)}`)
    return this.refreshFailed(
      connectionId,
      new IntegrationUpstreamException(
        'calendly',
        connectionId,
        'Could not reach Calendly token endpoint',
      ),
    )
  }

  /** Record a failed refresh on the connection's health; returns `err` to throw. */
  private async refreshFailed(connectionId: string, err: Error): Promise<Error> {
    await this.health.markFailure(connectionId, err)
    return err
  }

  /** Callers that just used a token successfully report it here. */
  async markHealthy(connectionId: string): Promise<void> {
    await this.health.markOk(connectionId)
  }

  async getUserUri(connectionId: string): Promise<string> {
    const { data } = await this.calendlyRepository.findUserUri(connectionId)

    if (!data) throw new NotFoundException('Calendly credentials not found')
    return data.user_uri as string
  }

  async verifyOwnership(connectionId: string, userId: string): Promise<void> {
    const { data } = await this.connectionsRepository.findIdByConnectionAndUser(
      connectionId,
      userId,
    )

    // 410 (not 404) so the per-view live-value tile renders the inline
    // reattach prompt. Mirrors the GA `verifyOwnership` change.
    if (!data) throw new ConnectionMissingException('calendly', connectionId)
  }
}
