import { Controller, Get, Logger, Query, Req, Res, UseGuards } from '@nestjs/common'
import type { Response } from 'express'
import { SupabaseAuthGuard } from '../../auth/supabase-auth.guard'
import { OAuthCallbackError, StripeOAuthService } from './oauth'
import { buildOAuthRedirect, OAuthContextService } from '../../connections/oauth-context'
import type { AuthenticatedRequest } from '../../common/types'

@Controller('stripe')
export class StripeConnectionController {
  private readonly logger = new Logger(StripeConnectionController.name)

  constructor(
    private readonly stripeOAuthService: StripeOAuthService,
    private readonly oauthContext: OAuthContextService,
  ) {}

  /**
   * Protected — frontend calls this to get the Stripe Connect OAuth URL.
   * Optional query params (validated — see OAuthContextService):
   * projectId, reconnectConnectionId (a `stripe` Connect connection), returnTo.
   */
  @Get('oauth/start')
  @UseGuards(SupabaseAuthGuard)
  async startOAuth(
    @Req() req: AuthenticatedRequest,
    @Query('projectId') projectId?: string,
    @Query('reconnectConnectionId') reconnectConnectionId?: string,
    @Query('returnTo') returnTo?: string,
  ): Promise<{ url: string }> {
    const ctx = await this.oauthContext.resolveStart(req.authUser.id, ['stripe'], {
      projectId,
      reconnectConnectionId,
      returnTo,
    })
    return { url: await this.stripeOAuthService.getOAuthUrl(req.authUser.id, ctx) }
  }

  /** Public — Stripe redirects here after the user authorises. */
  @Get('oauth/callback')
  async handleCallback(
    @Query('code') code: string,
    @Query('state') state: string,
    @Query('error') oauthError: string | undefined,
    @Res() res: Response,
  ) {
    // Stripe sets `?error=access_denied` when the user clicks "Cancel"
    // on the consent screen — distinguish that from server-side
    // failures so the frontend can show "you cancelled" rather than
    // "something broke".
    if (oauthError) {
      const reason = oauthError === 'access_denied' ? 'cancelled' : 'token_exchange'
      this.logger.warn(`Stripe OAuth callback received error=${oauthError}`)
      const returnTo = await this.stripeOAuthService.returnToForState(state)
      return res.redirect(buildOAuthRedirect(returnTo, { stripe: 'error', reason }))
    }

    try {
      const result = await this.stripeOAuthService.handleOAuthCallback(code, state)
      // New connection (or a different Stripe account on reconnect): land
      // on the product picker so the user can scope it immediately. Same
      // pattern as Google Analytics' property picker.
      return res.redirect(
        buildOAuthRedirect(result.returnTo, {
          stripe: result.pickProducts ? 'select-products' : 'connected',
          connectionId: result.connectionId,
          reconnected: result.reconnected ? '1' : null,
        }),
      )
    } catch (err) {
      // `OAuthCallbackError` carries a structured reason code. Anything
      // else is unclassified — fall back to `unknown`. Either way the
      // service has already logged the actual cause; this redirect is
      // just for the user-facing message.
      const reason: string = err instanceof OAuthCallbackError ? err.reason : 'unknown'
      const returnTo = err instanceof OAuthCallbackError ? err.returnTo : null
      this.logger.warn(
        `Stripe OAuth callback failed with reason=${reason}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      )
      return res.redirect(buildOAuthRedirect(returnTo, { stripe: 'error', reason }))
    }
  }
}
