import { Controller, Get, Param, Put, Req, UseGuards, ParseUUIDPipe } from '@nestjs/common'
import { SupabaseAuthGuard } from '../auth/supabase-auth.guard'
import { ProjectSettingsService } from './project-settings.service'
import type { AuthenticatedRequest } from '../common/types'
import { ValidBody } from '../common/validation/zod.pipe'
import { UpdateProjectSettingsBody } from './project-settings.schemas'

@UseGuards(SupabaseAuthGuard)
@Controller('project-settings')
export class ProjectSettingsController {
  constructor(private readonly projectSettingsService: ProjectSettingsService) {}

  @Get(':projectId')
  async get(@Param('projectId', ParseUUIDPipe) projectId: string, @Req() req: AuthenticatedRequest) {
    return this.projectSettingsService.get(projectId, req.authUser.id)
  }

  @Put(':projectId')
  async update(
    @Param('projectId', ParseUUIDPipe) projectId: string,
    @ValidBody(UpdateProjectSettingsBody) dto: UpdateProjectSettingsBody,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.projectSettingsService.update(projectId, req.authUser.id, dto)
  }
}
