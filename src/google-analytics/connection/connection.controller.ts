import { Controller, Get, Logger, Patch, Query, Req, Res, UseGuards } from '@nestjs/common'
import type { Request } from 'express'
import { SupabaseAuthGuard } from '../../auth/supabase-auth.guard'
import { GoogleAnalyticsOAuthService } from './oauth'
import { GoogleAnalyticsPropertiesService } from './properties'
import { OAuthContextService } from '../../connections/oauth-context'
import type { AuthenticatedRequest } from '../../common/types'
import { ValidBody } from '../../common/validation/zod.pipe'
import { SaveGaPropertyBody } from './connection.schemas'

/** Derive the backend's own public base URL from request headers. */
function backendBaseUrl(req: Request): string {
  const proto =
    (req.headers['x-forwarded-proto'] as string | undefined) ??
    (req.hostname === 'localhost' ? 'http' : 'https')
  const host =
    (req.headers['x-forwarded-host'] as string | undefined) ??
    req.headers['host'] ??
    'localhost:3001'
  return `${proto}://${host}`
}

@Controller('google-analytics')
export class GoogleAnalyticsConnectionController {
  private readonly logger = new Logger(GoogleAnalyticsConnectionController.name)

  constructor(
    private readonly oauthService: GoogleAnalyticsOAuthService,
    private readonly propertiesService: GoogleAnalyticsPropertiesService,
    private readonly oauthContext: OAuthContextService,
  ) {}

  /**
   * Optional query params (all validated — see OAuthContextService):
   *   projectId              — create the connection in this project
   *   reconnectConnectionId  — replace this GA connection's credentials
   *   returnTo               — /hub… or /onboarding… path to land on after
   */
  @UseGuards(SupabaseAuthGuard)
  @Get('oauth/start')
  async oauthStart(
    @Req() req: AuthenticatedRequest & Request,
    @Query('projectId') projectId?: string,
    @Query('reconnectConnectionId') reconnectConnectionId?: string,
    @Query('returnTo') returnTo?: string,
  ) {
    const ctx = await this.oauthContext.resolveStart(req.authUser.id, ['google_analytics'], {
      projectId,
      reconnectConnectionId,
      returnTo,
    })
    const redirectUri = `${backendBaseUrl(req)}/google-analytics/oauth/callback`
    const url = await this.oauthService.getOAuthUrl(req.authUser.id, redirectUri, ctx)
    return { url }
  }

  // No auth guard — called by Google's redirect (no Bearer token)
  @Get('oauth/callback')
  async oauthCallback(
    @Query('code') code: string,
    @Query('state') state: string,
    @Query('error') oauthError: string | undefined,
    @Req() req: Request,
    @Res() res: any,
  ) {
    // Google sends `?error=access_denied` when the user clicks
    // "Cancel" on the consent screen. Distinguish that from server-
    // side failures so the frontend can show the right message.
    if (oauthError) {
      const reason = oauthError === 'access_denied' ? 'cancelled' : 'token_exchange'
      this.logger.warn(`GA OAuth callback received error=${oauthError}`)
      return res.redirect(await this.oauthService.errorRedirectForState(state, reason))
    }
    const redirectUri = `${backendBaseUrl(req)}/google-analytics/oauth/callback`
    const redirectUrl = await this.oauthService.handleOAuthCallback(code, state, redirectUri)
    res.redirect(redirectUrl)
  }

  @UseGuards(SupabaseAuthGuard)
  @Get('properties')
  async getProperties(
    @Query('connectionId') connectionId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    const properties = await this.propertiesService.getProperties(connectionId, req.authUser.id)
    return { properties }
  }

  @UseGuards(SupabaseAuthGuard)
  @Patch('property')
  async saveProperty(
    @Query('connectionId') connectionId: string,
    @ValidBody(SaveGaPropertyBody) body: SaveGaPropertyBody,
    @Req() req: AuthenticatedRequest,
  ) {
    await this.propertiesService.saveProperty(connectionId, body.propertyId, req.authUser.id)
    return { ok: true }
  }
}
