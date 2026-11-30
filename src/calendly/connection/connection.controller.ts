import { Controller, Get, Logger, Query, Req, Res, UseGuards } from '@nestjs/common'
import { SupabaseAuthGuard } from '../../auth/supabase-auth.guard'
import { CalendlyOAuthService } from './oauth'
import { OAuthContextService } from '../../connections/oauth-context'
import type { AuthenticatedRequest } from '../../common/types'

@Controller('calendly')
export class CalendlyConnectionController {
  private readonly logger = new Logger(CalendlyConnectionController.name)

  constructor(
    private readonly calendlyOAuthService: CalendlyOAuthService,
    private readonly oauthContext: OAuthContextService,
  ) {}

  /**
   * Optional query params (validated — see OAuthContextService):
   * projectId, reconnectConnectionId (a Calendly connection), returnTo.
   */
  @UseGuards(SupabaseAuthGuard)
  @Get('oauth/start')
  async oauthStart(
    @Req() req: AuthenticatedRequest,
    @Query('projectId') projectId?: string,
    @Query('reconnectConnectionId') reconnectConnectionId?: string,
    @Query('returnTo') returnTo?: string,
  ) {
    const ctx = await this.oauthContext.resolveStart(req.authUser.id, ['calendly'], {
      projectId,
      reconnectConnectionId,
      returnTo,
    })
    const url = await this.calendlyOAuthService.getOAuthUrl(req.authUser.id, ctx)
    return { url }
  }

  // No guard — called by Calendly's redirect (no Bearer token)
  @Get('oauth/callback')
  async oauthCallback(
    @Query('code') code: string,
    @Query('state') state: string,
    @Query('error') oauthError: string | undefined,
    @Res() res: any,
  ) {
    // Calendly sets `?error=access_denied` when the user clicks
    // "Cancel" on the consent screen. Distinguish that from server-
    // side failures so the frontend can show "you cancelled" rather
    // than "something broke".
    if (oauthError) {
      const reason = oauthError === 'access_denied' ? 'cancelled' : 'token_exchange'
      this.logger.warn(`Calendly OAuth callback received error=${oauthError}`)
      return res.redirect(await this.calendlyOAuthService.errorRedirectForState(state, reason))
    }
    const redirectUrl = await this.calendlyOAuthService.handleOAuthCallback(code, state)
    res.redirect(redirectUrl)
  }
}
