import { HttpException, Injectable, Logger, NotFoundException } from '@nestjs/common'
import { randomBytes } from 'crypto'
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
import {
  fmtFailure,
  fmtOp,
  fmtUpstreamFailure,
} from '../../common/log-helpers'
import { SentryRepository } from './sentry.repository'
import { isRejectedGrantStatus, SingleFlight } from '../../common/single-flight'
import { SentryOAuthClient, SentryOAuthHttpError } from '../sentry-oauth.client'

interface StoredTokens {
  userId: string
  accessToken: string
  refreshToken: string
  expiresAt: Date
  installationId: string
}

/** Access token still good for more than 5 minutes. */
function isFresh(expiresAt: Date): boolean {
  return expiresAt.getTime() > Date.now() + 5 * 60 * 1000
}

/**
 * Sentry's OAuth flow is shaped a bit differently from Calendly /
 * Google's. They call it a "Public Integration" — the user installs
 * the integration into their Sentry org rather than authorising a
 * single user, so the auth dance is:
 *
 *   1. Frontend opens `https://sentry.io/sentry-apps/<slug>/external-install/`
 *      (or, if our integration is published, the standard
 *      `/oauth/authorize/`). For unpublished integrations the
 *      external-install URL is what works for any org admin.
 *      We pass `state` so we can match the redirect back to the user.
 *   2. User picks an org + clicks "Install".
 *   3. Sentry redirects to our `redirect_uri?code=<>&installationId=<>&state=<>`.
 *   4. We POST to `/api/0/sentry-app-installations/{installationId}/authorizations/`
 *      with `client_id`, `client_secret`, `grant_type=authorization_code`,
 *      `code`. Returns `access_token`, `refresh_token`, `expires_at`.
 *   5. Refresh later: POST same endpoint with `grant_type=refresh_token`.
 *
 * Tokens are short-lived (8 hours per Sentry docs); refresh rotates
 * the refresh token.
 *
 * Spec / reference docs we used:
 *   - https://docs.sentry.io/api/integrations/auth-tokens/
 *   - https://docs.sentry.io/organization/integrations/integration-platform/
 */
@Injectable()
export class SentryOAuthService {
  private readonly logger = new Logger(SentryOAuthService.name)
  /** One refresh per connection at a time (see `ensureFreshToken`). */
  private readonly refreshes = new SingleFlight<string>()

  readonly clientId = process.env.SENTRY_CLIENT_ID!
  readonly clientSecret = process.env.SENTRY_CLIENT_SECRET!
  readonly redirectUri = `${process.env.WEBHOOK_BASE_URL ?? 'http://localhost:3001'}/sentry/oauth/callback`
  readonly authBase = 'https://sentry.io'
  // Sentry's integration slug — the lowercase-hyphenated identifier of
  // our Public Integration (e.g. `databerry`, not the long `client_id`
  // hex string). Shown on the integration's settings page in Sentry as
  // "Slug". Required for the install URL to resolve; falls back to
  // `clientId` only so dev environments without it set fail with a
  // clear 404 from Sentry rather than a missing-env crash on startup.
  readonly slug = process.env.SENTRY_INTEGRATION_SLUG ?? process.env.SENTRY_CLIENT_ID!

  constructor(
    private readonly connectionsRepository: ConnectionsRepository,
    private readonly health: ConnectionHealthService,
    private readonly sentryRepository: SentryRepository,
    private readonly oauthContext: OAuthContextService,
  ) {}

  async getOAuthUrl(
    userId: string,
    name?: string,
    ctx: OAuthContext = EMPTY_OAUTH_CONTEXT,
  ): Promise<string> {
    const state = randomBytes(16).toString('hex')

    const { error } = await this.oauthContext.insertState(
      'sentry_oauth_state',
      { state, user_id: userId, name: name ?? null },
      ctx,
    )

    if (error) {
      this.logger.error(
        `Failed to store Sentry OAuth state for user ${userId}: ${error.message}`,
      )
      throw new Error('Failed to store OAuth state: ' + error.message)
    }

    // Sentry's external-install URL — works for both published and
    // unpublished integrations. Uses the integration's slug (lowercase-
    // hyphenated name), which is distinct from the OAuth `client_id` —
    // see the `slug` field for env-var wiring.
    const url = new URL(`${this.authBase}/sentry-apps/${this.slug}/external-install/`)
    url.searchParams.set('state', state)

    return url.toString()
  }

  /** Redirect for a callback with `?error=`; honours the flow's `returnTo`. */
  async errorRedirectForState(state: string | undefined, reason: string): Promise<string> {
    let ctx = EMPTY_OAUTH_CONTEXT
    if (state) {
      const { data } = await this.sentryRepository.findOAuthStateByState(state)
      ctx = contextFromStateRow(data)
      if (data) await this.sentryRepository.deleteOAuthStateByState(state)
    }
    return buildOAuthRedirect(ctx.returnTo, { sentry: 'error', reason })
  }

  /**
   * Sentry's install redirect URL shape:
   *   `<redirect_uri>?installationId=<uuid>&code=<>&state=<>`
   *
   * `installationId` is unique per (org, integration) pair and is
   * required for every subsequent token-refresh call. We store it on
   * the connection row.
   */
  async handleOAuthCallback(
    code: string,
    state: string,
    installationId: string,
  ): Promise<string> {
    const { data: stateRow } = await this.sentryRepository.findOAuthStateByState(state)

    if (!stateRow) {
      this.logger.warn(`Sentry OAuth state not found (state=${state})`)
      return buildOAuthRedirect(null, { sentry: 'error', reason: 'state_invalid' })
    }

    const userId = stateRow.user_id as string
    const ctx = contextFromStateRow(stateRow)
    const errorRedirect = (reason: string) =>
      buildOAuthRedirect(ctx.returnTo, { sentry: 'error', reason })
    const connectionName = (stateRow.name as string | null) ?? 'Sentry'

    try {
      const oauthClient = new SentryOAuthClient(this.clientId, this.clientSecret)
      let tokens: {
        token: string
        refreshToken: string
        expires_at?: string
        expiresAt?: string
      }
      try {
        tokens = await oauthClient.exchangeAuthorizationCode(installationId, code)
      } catch (err) {
        if (err instanceof SentryOAuthHttpError) {
          this.logger.error(
            fmtUpstreamFailure('Sentry token exchange', err.status, err.body, {
              userId,
              installationId,
            }),
          )
        } else {
          this.logger.error(fmtFailure('Sentry token exchange', err, { userId, installationId }))
        }
        return errorRedirect('token_exchange')
      }

      const expiresAtIso = tokens.expires_at ?? tokens.expiresAt
      if (!expiresAtIso) {
        this.logger.error('Sentry token response missing expires_at field')
        return errorRedirect('token_exchange')
      }

      let installData: { organization?: { slug: string } }
      try {
        installData = await oauthClient.getInstallation(installationId, tokens.token)
      } catch (err) {
        if (err instanceof SentryOAuthHttpError) {
          this.logger.error(
            fmtUpstreamFailure('Sentry install lookup', err.status, err.body, {
              userId,
              installationId,
            }),
          )
        } else {
          this.logger.error(fmtFailure('Sentry install lookup', err, { userId, installationId }))
        }
        return errorRedirect('account_resolve')
      }
      const orgSlug = installData.organization?.slug
      if (!orgSlug) {
        this.logger.error(
          'Sentry install lookup response missing organization.slug',
        )
        return errorRedirect('account_resolve')
      }

      // Step 5 — persist. Same shape as `connections_calendly`.
      const credentials = {
        access_token: encryptForUser(tokens.token, userId),
        refresh_token: encryptForUser(tokens.refreshToken, userId),
        expires_at: expiresAtIso,
        org_slug: orgSlug,
        installation_id: installationId,
      }

      const reconnectId = await this.oauthContext.reconnectTarget(ctx, userId, 'sentry')
      let connectionId: string
      if (reconnectId) {
        // Reconnect in place — same connection id, so its views keep working.
        const { error } = await this.oauthContext.replaceCredentials(
          'connections_sentry',
          reconnectId,
          credentials,
        )
        if (error) {
          this.logger.error(
            fmtFailure('Sentry replace credentials', error, { userId, connectionId: reconnectId }),
          )
          return errorRedirect('credentials_save')
        }
        connectionId = reconnectId
      } else {
        const { data: conn, error: connErr } = await this.connectionsRepository.insert({
          name: connectionName,
          type: 'sentry',
          user_id: userId,
          project_id: ctx.projectId,
        })

        if (connErr) {
          this.logger.error(
            fmtFailure('Sentry create connection row', connErr, { userId }),
          )
          return errorRedirect('credentials_save')
        }

        const { error: credErr } = await this.sentryRepository.insert({
          connection_id: conn.id,
          ...credentials,
        })

        if (credErr) {
          this.logger.error(
            fmtFailure('Sentry insert credentials', credErr, {
              userId,
              connectionId: conn.id,
            }),
          )
          await this.connectionsRepository.deleteById(conn.id)
          return errorRedirect('credentials_save')
        }
        connectionId = conn.id as string
      }

      this.health.forget(connectionId)
      await this.health.markOk(connectionId)
      this.logger.log(
        fmtOp(reconnectId ? 'Sentry reconnected' : 'Sentry connected', {
          userId,
          connectionId,
          orgSlug,
        }),
      )
      return buildOAuthRedirect(ctx.returnTo, {
        sentry: 'connected',
        connectionId,
        reconnected: reconnectId ? '1' : null,
      })
    } finally {
      await this.sentryRepository.deleteOAuthStateByState(state)
    }
  }

  /**
   * Returns a fresh access token, refreshing in-place when the cached
   * one is within 5 minutes of expiry. Sentry rotates the refresh token
   * on every refresh, so — exactly like Calendly — refreshes are single-
   * flight per connection, a rejected grant triggers one re-read (another
   * instance may have rotated it), and a failed write of the rotated
   * token throws.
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
      if (!(err instanceof SentryOAuthHttpError) || !isRejectedGrantStatus(err.status)) {
        throw await this.refreshError(connectionId, err)
      }
      const latest = await this.readCredentials(connectionId)
      if (latest.refreshToken === creds.refreshToken) throw await this.refreshError(connectionId, err)
      this.logger.log(`Sentry refresh token for ${connectionId} was rotated elsewhere — using the new one`)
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

  private async readCredentials(connectionId: string): Promise<StoredTokens> {
    const { data, error } = await this.sentryRepository.findWithUserJoin(connectionId)

    if (error) {
      this.logger.error(
        `Sentry credentials lookup errored for connection ${connectionId}: ${error.message}`,
      )
      throw new NotFoundException('Sentry credentials lookup failed')
    }
    if (!data) {
      this.logger.warn(`Sentry credentials missing for connection ${connectionId}`)
      throw new NotFoundException('Sentry credentials not found')
    }

    const userId = (
      Array.isArray(data.connections) ? data.connections[0] : data.connections
    )?.user_id as string | undefined
    if (!userId) {
      this.logger.error(`Sentry credentials orphaned (no user_id) for ${connectionId}`)
      throw new NotFoundException('Sentry credentials not found')
    }

    const accessTokenRaw = data.access_token as string
    const refreshTokenRaw = data.refresh_token as string
    return {
      userId,
      accessToken: isEncrypted(accessTokenRaw) ? decryptForUser(accessTokenRaw, userId) : accessTokenRaw,
      refreshToken: isEncrypted(refreshTokenRaw)
        ? decryptForUser(refreshTokenRaw, userId)
        : refreshTokenRaw,
      expiresAt: new Date(data.expires_at as string),
      installationId: data.installation_id as string,
    }
  }

  /** Refresh with `creds.refreshToken` and store the rotated pair. Throws the raw client error. */
  private async refresh(connectionId: string, creds: StoredTokens): Promise<string> {
    this.logger.log(`Refreshing Sentry token for connection ${connectionId}`)
    const tokens = await new SentryOAuthClient(this.clientId, this.clientSecret).refreshAccessToken(
      creds.installationId,
      creds.refreshToken,
    )
    const newExpiresAt = tokens.expires_at ?? tokens.expiresAt
    if (!newExpiresAt) {
      throw new IntegrationUpstreamException(
        'sentry',
        connectionId,
        'Sentry refresh response missing expires_at',
      )
    }

    // Re-encrypt — Sentry rotates the refresh token on every refresh.
    const row = {
      access_token: encryptForUser(tokens.token, creds.userId),
      refresh_token: encryptForUser(tokens.refreshToken, creds.userId),
      expires_at: newExpiresAt,
    }
    let { error } = await this.sentryRepository.updateTokens(connectionId, row)
    if (error) ({ error } = await this.sentryRepository.updateTokens(connectionId, row))
    if (error) {
      this.logger.error(
        `Sentry: ROTATED REFRESH TOKEN NOT STORED for connection ${connectionId} — the old one is ` +
          `already consumed, so the user will have to reconnect: ${error.message}`,
      )
      throw new IntegrationUpstreamException(
        'sentry',
        connectionId,
        "Couldn't save the refreshed Sentry credentials",
      )
    }

    await this.health.markOk(connectionId)
    return tokens.token
  }

  /** Map a refresh failure to the exception callers get, and record it on health. */
  private async refreshError(connectionId: string, err: unknown): Promise<Error> {
    if (err instanceof HttpException) return this.refreshFailed(connectionId, err)
    if (err instanceof SentryOAuthHttpError) {
      const detail = err.body
      if (err.status >= 500) {
        this.logger.warn(
          `Sentry refresh upstream error (${err.status}) for ${connectionId}: ${detail.slice(0, 200)}`,
        )
        return this.refreshFailed(
          connectionId,
          new IntegrationUpstreamException(
            'sentry',
            connectionId,
            `Sentry token endpoint returned ${err.status}`,
          ),
        )
      }
      this.logger.warn(
        `Sentry refresh failed for connection ${connectionId} (${err.status}): ${detail.slice(0, 200)}`,
      )
      return this.refreshFailed(
        connectionId,
        new IntegrationReauthRequiredException('sentry', connectionId),
      )
    }
    this.logger.warn(`Sentry refresh network error for ${connectionId}: ${String(err)}`)
    return this.refreshFailed(
      connectionId,
      new IntegrationUpstreamException(
        'sentry',
        connectionId,
        'Could not reach Sentry token endpoint',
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

  async getOrgSlug(connectionId: string): Promise<string> {
    const { data } = await this.sentryRepository.findOrgSlug(connectionId)

    if (!data) throw new NotFoundException('Sentry credentials not found')
    return data.org_slug as string
  }

  async verifyOwnership(connectionId: string, userId: string): Promise<void> {
    const { data } = await this.connectionsRepository.findIdByConnectionAndUser(
      connectionId,
      userId,
    )

    if (!data) throw new ConnectionMissingException('sentry', connectionId)
  }
}
