import {
  BadRequestException,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common'
import { Throttle } from '@nestjs/throttler'
import { SupabaseAuthGuard } from '../auth/supabase-auth.guard'
import { RequiresDataAccess } from '../billing/data-access.guard'
import type { AuthenticatedRequest } from '../common/types'
import { ValidBody } from '../common/validation/zod.pipe'
import { DecisionsService } from './decisions.service'
import { AnalyzeDecisionBody, CreateDecisionBody, UpdateDecisionBody } from './decisions.schemas'

/**
 * Decisions pinned to a project's graph.
 *
 *   GET    /decisions?projectId=…      → the project's decisions, oldest first
 *   POST   /decisions                  → { projectId, happenedOn, title, note? }
 *   PATCH  /decisions/:id              → { happenedOn?, title?, note? }
 *   DELETE /decisions/:id
 *   POST   /decisions/:id/analysis     → { tz? } — before/after numbers + AI read
 */
@Controller('decisions')
@UseGuards(SupabaseAuthGuard)
export class DecisionsController {
  constructor(private readonly decisions: DecisionsService) {}

  @Get()
  list(@Req() req: AuthenticatedRequest, @Query('projectId') projectId: string) {
    if (!projectId) throw new BadRequestException('projectId is required')
    return this.decisions.list(req.authUser.id, projectId)
  }

  @Post()
  create(
    @Req() req: AuthenticatedRequest,
    @ValidBody(CreateDecisionBody) body: CreateDecisionBody,
  ) {
    return this.decisions.create(req.authUser.id, body)
  }

  @Patch(':id')
  update(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @ValidBody(UpdateDecisionBody) body: UpdateDecisionBody,
  ) {
    return this.decisions.update(req.authUser.id, id, body)
  }

  @Delete(':id')
  remove(@Req() req: AuthenticatedRequest, @Param('id', ParseUUIDPipe) id: string) {
    return this.decisions.remove(req.authUser.id, id)
  }

  /** Reads several providers and calls the AI — kept to a few a minute. */
  @Throttle({ default: { limit: 6, ttl: 60_000 } })
  @RequiresDataAccess()
  @Post(':id/analysis')
  analyze(
    @Req() req: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @ValidBody(AnalyzeDecisionBody) body: AnalyzeDecisionBody,
  ) {
    return this.decisions.analyze(req.authUser.id, id, body.tz ?? 'UTC')
  }
}
