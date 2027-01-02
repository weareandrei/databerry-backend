import { BadRequestException, Controller, Get, Query, Req, UseGuards } from '@nestjs/common'
import { Throttle } from '@nestjs/throttler'
import { SupabaseAuthGuard } from '../auth/supabase-auth.guard'
import type { AuthenticatedRequest } from '../common/types'
import { ProjectHealthService } from './project-health.service'

/** `GET /project-health?projectId=…` → every check, problems first. */
@Controller('project-health')
@UseGuards(SupabaseAuthGuard)
export class ProjectHealthController {
  constructor(private readonly health: ProjectHealthService) {}

  // Each run asks every connected tool, so keep it to a handful a minute.
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Get()
  check(@Req() req: AuthenticatedRequest, @Query('projectId') projectId: string) {
    if (!projectId) throw new BadRequestException('projectId is required')
    return this.health.check(req.authUser.id, projectId)
  }
}
