import { Controller, Get, Req, UseGuards } from '@nestjs/common'
import { SupabaseAuthGuard, type AuthUser } from '../auth/supabase-auth.guard'
import { AiInsightsService } from './ai-insights.service'
import type { AiInsightsResponse } from './ai-insights.types'

@Controller('ai-insights')
@UseGuards(SupabaseAuthGuard)
export class AiInsightsController {
  constructor(private readonly service: AiInsightsService) {}

  /** Home's insights: the latest read, or that one is on its way. */
  @Get()
  get(@Req() req: { authUser: AuthUser }): Promise<AiInsightsResponse> {
    return this.service.getForUser(req.authUser.id, req.authUser.email ?? null)
  }
}
