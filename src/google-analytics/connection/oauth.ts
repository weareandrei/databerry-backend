import { HttpException, Injectable, Logger, NotFoundException } from '@nestjs/common'
import { randomBytes } from 'crypto'
import { ConnectionsRepository } from '../../connections/connections.repository'
import { ConnectionHealthService } from '../../connections/connection-health.service'
import {
  ConnectionMissingException,
  ConnectionNeedsSetupException,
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
  type LogContext,
} from '../../common/log-helpers'
import { GoogleAnalyticsRepository } from './google-analytics.repository'
import { isRejectedGrantStatus, SingleFlight } from '../../common/single-flight'
import {
  GoogleAnalyticsAdminClient,
  GoogleAnalyticsAdminError,
  type GAProperty,
} from '../google-analytics-admin.client'
import { GoogleOAuthClient, GoogleOAuthHttpError } from '../google-oauth.client'

export type { GAProperty }

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth'
const ANALYTICS_SCOPE = 'https://www.googleapis.com/auth/analytics.readonly'
const GOOGLE_SCOPES = [ANALYTICS_SCOPE, 'https://www.googleapis.com/auth/webmasters.readonly']

/**
 * Google's consent screen lets the user untick each permission. Without the
 * Analytics one the connection can't read anything, so it isn't saved.
 * (Search Console is optional — its panel asks for it on its own.)
 * An absent `scope` field means Google didn't say; assume it was granted.
 */
export function grantedAnalytics(scope: string | undefined): boolean {
  return scope === undefined || scope.split(' ').includes(ANALYTICS_SCOPE)
}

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
export class GoogleAnalyticsOAuthService {
  private readonly logger = new Logger(GoogleAnalyticsOAuthService.name)
  /** One refresh per connection at a time (see `ensureFreshToken`). */
  private readonly refreshes = new SingleFlight<string>()

  readonly clientId = process.env.GA_CLIENT_ID!
  readonly clientSecret = process.env.GA_CLIENT_SECRET!

  constructor(
    private readonly connectionsRepository: ConnectionsRepository,
    private readonly health: ConnectionHealthService,
    private readonly gaRepository: GoogleAnalyticsRepository,
    private readonly oauthContext: OAuthContextService,
  ) {}

  async getOAuthUrl(
    userId: string,
    redirectUri: string,
    ctx: OAuthContext = EMPTY_OAUTH_CONTEXT,
  ): Promise<string> {
    const state = randomBytes(16).toString('hex')
    const { error } = await this.oauthContext.insertState(
      'google_analytics_oauth_state',
      { state, user_id: userId },
      ctx,
    )
    if (error) {
      this.logger.error(`Failed to store GA OAuth state for user ${userId}: ${error.message}`)
      throw new Error('Failed to store OAuth state: ' + error.message)
    }

    const url = new URL(AUTH_URL)
    url.searchParams.set('client_id', this.clientId)
    url.searchParams.set('redirect_uri', redirectUri)
    url.searchParams.set('response_type', 'code')
    // Search Console rides on the same Google connection: the overview's
    // "Searches" tab reads what people searched before landing on the site.
    url.searchParams.set('scope', GOOGLE_SCOPES.join(' '))
    url.searchParams.set('include_granted_scopes', 'true')
    url.searchParams.set('access_type', 'offline')
    url.searchParams.set('prompt', 'consent')
    url.searchParams.set('state', state)
    return url.toString()
  }

  /**
   * Redirect for a callback that came back with `?error=` (user cancelled
   * etc.): lands on the flow's `returnTo` when the state is known, and
   * consumes the state row.
   */
  async errorRedirectForState(state: string | undefined, reason: string): Promise<string> {
    let ctx = EMPTY_OAUTH_CONTEXT
    if (state) {
      const { data } = await this.gaRepository.findOAuthStateByState(state)
      ctx = contextFromStateRow(data)
      if (data) await this.gaRepository.deleteOAuthStateByState(state)
    }
    return buildOAuthRedirect(ctx.returnTo, { google_analytics: 'error', reason })
  }

  async handleOAuthCallback(code: string, state: string, redirectUri: string): Promise<string> {
    const { data: stateRow } = await this.gaRepository.findOAuthStateByState(state)

    if (!stateRow) {
      this.logger.warn(`GA OAuth state not found (state=${state})`)
      return buildOAuthRedirect(null, { google_analytics: 'error', reason: 'state_invalid' })
    }

    const userId = stateRow.user_id as string
    const ctx = contextFromStateRow(stateRow)
    // Reason codes match the frontend's `useOAuthCallback`. `no-properties` and `select-property`
    // are *successful* terminal states (not errors) — the user just has
    // one more thing to do on our side.
    const redirect = (params: Record<string, string | null>) =>
      buildOAuthRedirect(ctx.returnTo, params)
    const errorRedirect = (reason: string) => redirect({ google_analytics: 'error', reason })

    try {
      const oauthClient = new GoogleOAuthClient(this.clientId, this.clientSecret)
      let tokens: { access_token: string; refresh_token?: string; expires_in: number; scope?: string }
      try {
        tokens = await oauthClient.exchangeAuthorizationCode(code, redirectUri)
      } catch (err) {
        if (err instanceof GoogleOAuthHttpError) {
          this.logger.error(
            fmtUpstreamFailure('GA token exchange', err.status, err.body, { userId }),
          )
        } else {
          this.logger.error(fmtFailure('GA token exchange', err, { userId }))
        }
        return errorRedirect('token_exchange')
      }

      if (!tokens.refresh_token) {
        this.logger.error('GA token exchange missing refresh_token')
        return errorRedirect('token_exchange')
      }

      if (!grantedAnalytics(tokens.scope)) {
        this.logger.warn(fmtOp('GA OAuth: Analytics permission not granted', { userId }))
        return errorRedirect('missing_scope')
      }

      const tokenExpiry = new Date(Date.now() + tokens.expires_in * 1000).toISOString()

      let properties: GAProperty[]
      try {
        properties = await new GoogleAnalyticsAdminClient(tokens.access_token).listProperties({
          userId,
        })
      } catch (err) {
        this.logger.error(fmtFailure('GA listProperties (post-OAuth)', err, { userId }))
        // A failed listing must not read as "no GA4 properties".
        if (err instanceof GoogleAnalyticsAdminError && err.missingScope) {
          return errorRedirect('missing_scope')
        }
        return errorRedirect('account_resolve')
      }

      // Encrypt OAuth tokens with the per-user envelope before write.
      // See `common/crypto/encryption.ts` for the algorithm rationale.
      // We have `userId` in scope from the OAuth state row, which is
      // exactly what the per-user key derivation needs.
      const credentials = {
        access_token: encryptForUser(tokens.access_token, userId),
        refresh_token: encryptForUser(tokens.refresh_token, userId),
        token_expiry: tokenExpiry,
      }

      const reconnectId = await this.oauthContext.reconnectTarget(ctx, userId, 'google_analytics')
      let connectionId: string
      let selected: GAProperty | null

      if (reconnectId) {
        // Reconnect in place: new tokens on the SAME connection, so every
        // view / setting pointing at it keeps working. Keep the selected
        // property if this Google account can still see it; otherwise
        // auto-pick a sole property or ask the user to choose again.
        const { data: current } = await this.gaRepository.findPropertyId(reconnectId)
        selected =
          properties.find(p => p.id === current?.property_id) ??
          (properties.length === 1 ? properties[0] : null)
        const { error } = await this.oauthContext.replaceCredentials(
          'connections_google_analytics',
          reconnectId,
          {
            ...credentials,
            property_id: selected?.id ?? null,
            property_name: selected?.displayName ?? null,
          },
        )
        if (error) {
          this.logger.error(
            fmtFailure('GA replace credentials', error, { userId, connectionId: reconnectId }),
          )
          return errorRedirect('credentials_save')
        }
        connectionId = reconnectId
      } else {
        const { data: conn, error: connErr } = await this.connectionsRepository.insert({
          name: 'Google Analytics',
          type: 'google_analytics',
          user_id: userId,
          // The project the flow was started from (null → Common).
          project_id: ctx.projectId,
        })

        if (connErr) {
          this.logger.error(fmtFailure('GA create connection row', connErr, { userId }))
          return errorRedirect('credentials_save')
        }

        selected = properties.length === 1 ? properties[0] : null
        const { error: credErr } = await this.gaRepository.insert({
          connection_id: conn.id,
          ...credentials,
          property_id: selected?.id ?? null,
          property_name: selected?.displayName ?? null,
        })

        if (credErr) {
          this.logger.error(
            fmtFailure('GA insert credentials', credErr, {
              userId,
              connectionId: conn.id,
            }),
          )
          // Roll back the parent row so we don't leave an orphan.
          await this.connectionsRepository.deleteById(conn.id)
          return errorRedirect('credentials_save')
        }
        connectionId = conn.id as string
      }

      this.health.forget(connectionId)
      if (selected) {
        await this.health.markOk(connectionId)
      } else {
        await this.health.markError(
          connectionId,
          'needs_setup',
          properties.length === 0
            ? 'This Google account has no GA4 properties.'
            : 'Select which GA4 property to use.',
        )
      }

      this.logger.log(
        fmtOp(reconnectId ? 'GA reconnected' : 'GA connected', {
          userId,
          connectionId,
          propertyId: selected?.id ?? 'none-yet',
        }),
      )

      const reconnected = reconnectId ? '1' : null
      if (properties.length === 0) {
        return redirect({ google_analytics: 'no-properties', connectionId, reconnected })
      }
      if (!selected) {
        return redirect({ google_analytics: 'select-property', connectionId, reconnected })
      }
      return redirect({ google_analytics: 'connected', connectionId, reconnected })
    } finally {
      await this.gaRepository.deleteOAuthStateByState(state)
    }
  }

  /**
   * A valid access token for the connection, refreshed when it's within
   * 5 minutes of expiry. Concurrent callers share one refresh (single
   * flight). Google doesn't rotate refresh tokens, but a reconnect-in-
   * place does replace it — so on a rejected grant the row is re-read
   * once and the newer token used before declaring "needs reauth".
   */
  ensureFreshToken(connectionId: string): Promise<string> {
    return this.refreshes.run(connectionId, () => this.freshToken(connectionId))
  }

  private async freshToken(connectionId: string): Promise<string> {
    const creds = await this.readCredentials(connectionId)
    if (isFresh(creds.expiresAt)) {
      const minsLeft = Math.round((creds.expiresAt.getTime() - Date.now()) / 60_000)
      this.logger.log(`GA token still fresh for ${connectionId} (${minsLeft}m left, no refresh)`)
      return creds.accessToken
    }

    try {
      return await this.refresh(connectionId, creds)
    } catch (err) {
      if (!(err instanceof GoogleOAuthHttpError) || !isRejectedGrantStatus(err.status)) {
        throw await this.refreshError(connectionId, err)
      }
      const latest = await this.readCredentials(connectionId)
      if (latest.refreshToken === creds.refreshToken) throw await this.refreshError(connectionId, err)
      this.logger.log(`GA refresh token for ${connectionId} changed meanwhile — using the new one`)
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
    // Pull the parent connection's `user_id` alongside the credentials
    // — the per-user encryption envelope needs the UUID to derive the
    // decryption key. The `connections!inner(user_id)` syntax is
    // PostgREST's "embed-via-FK" notation; the `inner` flavour means
    // we get null instead of an empty array if the FK is dangling
    // (which we already special-case as `!data` below).
    const { data, error } = await this.gaRepository.findWithUserJoin(connectionId)

    // Distinguish three cases that previously all looked like "row missing":
    //   1. Supabase returned an actual error (missing column, network blip,
    //      schema cache miss). data is null AND error is set.
    //   2. Query succeeded but no row matched — orphaned connections row.
    //      data is null and error is null.
    //   3. Row found — proceed.
    if (error) {
      this.logger.error(
        `GA credentials lookup errored for connection ${connectionId}: ` +
          `code=${error.code ?? '?'} message=${error.message} details=${error.details ?? ''} hint=${error.hint ?? ''}`,
      )
      throw new NotFoundException('Google Analytics credentials lookup failed')
    }
    if (!data) {
      this.logger.warn(`GA credentials row missing for connection ${connectionId}`)
      throw new NotFoundException('Google Analytics credentials not found')
    }

    // Supabase returns embedded one-to-one relations as either an
    // array or a plain object depending on uniqueness inference;
    // normalise.
    const userId = (
      Array.isArray(data.connections) ? data.connections[0] : data.connections
    )?.user_id as string | undefined
    if (!userId) {
      this.logger.error(`GA credentials orphaned (no user_id) for connection ${connectionId}`)
      throw new NotFoundException('Google Analytics credentials not found')
    }

    // Decrypt-on-read with a plaintext fallback for rows that pre-date
    // the encryption migration.
    const accessTokenRaw = data.access_token as string
    const refreshTokenRaw = data.refresh_token as string
    return {
      userId,
      accessToken: isEncrypted(accessTokenRaw) ? decryptForUser(accessTokenRaw, userId) : accessTokenRaw,
      refreshToken: isEncrypted(refreshTokenRaw)
        ? decryptForUser(refreshTokenRaw, userId)
        : refreshTokenRaw,
      expiresAt: new Date(data.token_expiry as string),
    }
  }

  /** Refresh with `creds.refreshToken` and store the new access token. Throws the raw client error. */
  private async refresh(connectionId: string, creds: StoredTokens): Promise<string> {
    this.logger.log(`Refreshing GA token for connection ${connectionId}`)
    const tokens = await new GoogleOAuthClient(this.clientId, this.clientSecret).refreshAccessToken(
      creds.refreshToken,
    )
    const newExpiry = new Date(Date.now() + tokens.expires_in * 1000).toISOString()

    // Re-encrypt the new access_token before write — Google's refresh
    // response only returns a new access_token (the refresh_token is
    // re-used), so we only update the one column. A failed write is not
    // fatal here (the refresh token is still valid; the next call just
    // refreshes again), but it's logged loudly.
    const { error } = await this.gaRepository.updateTokens(connectionId, {
      access_token: encryptForUser(tokens.access_token, creds.userId),
      token_expiry: newExpiry,
    })
    if (error) {
      this.logger.error(
        `GA: refreshed access token NOT stored for ${connectionId} (will refresh again next call): ${error.message}`,
      )
    }

    this.logger.log(
      `✓ Refreshed GA token for ${connectionId} (expires_in=${tokens.expires_in}s, new_expiry=${newExpiry})`,
    )
    await this.health.markOk(connectionId)
    return tokens.access_token
  }

  /** Map a refresh failure to the exception callers get, and record it on health. */
  private async refreshError(connectionId: string, err: unknown): Promise<Error> {
    if (err instanceof HttpException) return this.refreshFailed(connectionId, err)
    if (err instanceof GoogleOAuthHttpError) {
      const detail = err.body
      if (err.status >= 500) {
        this.logger.warn(
          `GA refresh upstream error (${err.status}) for ${connectionId}: ${detail.slice(0, 200)}`,
        )
        return this.refreshFailed(
          connectionId,
          new IntegrationUpstreamException(
            'google_analytics',
            connectionId,
            `Google token endpoint returned ${err.status}`,
          ),
        )
      }
      this.logger.warn(
        `GA refresh failed for connection ${connectionId} (${err.status}): ${detail.slice(0, 200)}`,
      )
      return this.refreshFailed(
        connectionId,
        new IntegrationReauthRequiredException('google_analytics', connectionId),
      )
    }
    this.logger.warn(`GA refresh network error for ${connectionId}: ${String(err)}`)
    return this.refreshFailed(
      connectionId,
      new IntegrationUpstreamException(
        'google_analytics',
        connectionId,
        'Could not reach Google token endpoint',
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

  async getPropertyId(connectionId: string): Promise<string> {
    const { data } = await this.gaRepository.findPropertyId(connectionId)

    if (!data?.property_id) {
      // Typed so health records `needs_setup` (not a generic error); still a 404.
      const err = new ConnectionNeedsSetupException(
        connectionId,
        'No GA4 property configured for this connection. Select a property first.',
      )
      await this.health.markFailure(connectionId, err)
      throw err
    }
    return data.property_id as string
  }

  async verifyOwnership(connectionId: string, userId: string): Promise<void> {
    const { data } = await this.connectionsRepository.findIdByConnectionAndUser(
      connectionId,
      userId,
    )

    // 410 (not 404) so the per-view live-value tile can render the inline
    // "Reconnect" → reassign-connection-dialog flow instead of a generic
    // "Couldn't load value" badge. Same shape as the reauth path; see
    // `frontend/lib/api.ts#ConnectionMissingError`.
    if (!data) throw new ConnectionMissingException('google_analytics', connectionId)
  }

  /**
   * The property picker's list. A failed listing becomes the same typed
   * errors the data calls throw (reconnect vs. try later), never an empty
   * list that says "you have no properties".
   */
  async listPropertiesWithToken(
    token: string,
    ctx: LogContext & { connectionId: string },
  ): Promise<GAProperty[]> {
    try {
      return await new GoogleAnalyticsAdminClient(token).listProperties(ctx)
    } catch (err) {
      if (err instanceof GoogleAnalyticsAdminError) {
        if (err.status === 401 || err.missingScope) {
          throw new IntegrationReauthRequiredException(
            'google_analytics',
            ctx.connectionId,
            'Google did not let us list your Analytics properties. Reconnect Google and allow Analytics access.',
          )
        }
        throw new IntegrationUpstreamException(
          'google_analytics',
          ctx.connectionId,
          err.serviceDisabled
            ? 'The Google Analytics Admin API is not enabled for this app.'
            : `Google Analytics could not list properties right now (${err.status}). Try again in a moment.`,
        )
      }
      throw new IntegrationUpstreamException(
        'google_analytics',
        ctx.connectionId,
        'Could not reach Google Analytics. Try again in a moment.',
      )
    }
  }
}
