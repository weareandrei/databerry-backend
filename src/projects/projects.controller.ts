import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Param,
  Req,
  UseGuards,
  HttpCode,
  HttpStatus,
  ParseUUIDPipe,
} from '@nestjs/common'
import { SupabaseAuthGuard } from '../auth/supabase-auth.guard'
import { ProjectsService } from './projects.service'
import type { AuthenticatedRequest } from '../common/types'
import { ValidBody } from '../common/validation/zod.pipe'
import { CreateProjectBody, UpdateProjectBody } from './projects.schemas'

@Controller('projects')
@UseGuards(SupabaseAuthGuard)
export class ProjectsController {
  constructor(private readonly projectsService: ProjectsService) {}

  @Get()
  getAll(@Req() req: AuthenticatedRequest) {
    return this.projectsService.getProjects(req.authUser.id)
  }

  @Post()
  create(@ValidBody(CreateProjectBody) dto: CreateProjectBody, @Req() req: AuthenticatedRequest) {
    return this.projectsService.createProject(dto, req.authUser.id)
  }

  @Patch(':id')
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @ValidBody(UpdateProjectBody) dto: UpdateProjectBody,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.projectsService.updateProject(id, dto, req.authUser.id)
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(@Param('id', ParseUUIDPipe) id: string, @Req() req: AuthenticatedRequest) {
    return this.projectsService.deleteProject(id, req.authUser.id)
  }
}
