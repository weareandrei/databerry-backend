import { Controller, Get, Logger, Query, Req, Res, UseGuards } from '@nestjs/common'
import { SupabaseAuthGuard } from '../../auth/supabase-auth.guard'
import { SentryOAuthService } from './oauth'
import { OAuthContextService } from '../../connections/oauth-context'
import type { AuthenticatedRequest } from '../../common/types'

@Controller('sentry')
export class SentryConnectionController {
  private readonly logger = new Logger(SentryConnectionController.name)

  constructor(
    private readonly sentryOAuthService: SentryOAuthService,
    private readonly oauthContext: OAuthContextService,
  ) {}

  /**
   * Optional query params (validated — see OAuthContextService):
   * projectId, reconnectConnectionId (a Sentry connection), returnTo.
   */
  @UseGuards(SupabaseAuthGuard)
  @Get('oauth/start')
  async oauthStart(
    @Query('name') name: string | undefined,
    @Req() req: AuthenticatedRequest,
    @Query('projectId') projectId?: string,
    @Query('reconnectConnectionId') reconnectConnectionId?: string,
    @Query('returnTo') returnTo?: string,
  ) {
    const ctx = await this.oauthContext.resolveStart(req.authUser.id, ['sentry'], {
      projectId,
      reconnectConnectionId,
      returnTo,
    })
    const url = await this.sentryOAuthService.getOAuthUrl(req.authUser.id, name, ctx)
    return { url }
  }

  // No guard — called by Sentry's redirect (no Bearer token from us).
  // Sentry's install redirect carries `installationId` alongside the
  // usual `code` + `state`. The user can also click "Cancel" on the
  // install screen, in which case Sentry redirects with `?error=...`.
  @Get('oauth/callback')
  async oauthCallback(
    @Query('code') code: string,
    @Query('state') state: string,
    @Query('installationId') installationId: string,
    @Query('error') oauthError: string | undefined,
    @Res() res: any,
  ) {
    if (oauthError) {
      const reason = oauthError === 'access_denied' ? 'cancelled' : 'token_exchange'
      this.logger.warn(`Sentry OAuth callback received error=${oauthError}`)
      return res.redirect(await this.sentryOAuthService.errorRedirectForState(state, reason))
    }
    const redirectUrl = await this.sentryOAuthService.handleOAuthCallback(
      code,
      state,
      installationId,
    )
    res.redirect(redirectUrl)
  }
}
