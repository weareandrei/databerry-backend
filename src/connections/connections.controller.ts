import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Param,
  Body,
  Query,
  Req,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common'
import { SupabaseAuthGuard } from '../auth/supabase-auth.guard'
import { ConnectionsService } from './connections.service'
import type {
  CreateConnectionDto,
  UpdateConnectionDto,
  UpdateConnectionProjectDto,
} from './connections.service'
import type { AuthenticatedRequest } from '../common/types'

@Controller('connections')
@UseGuards(SupabaseAuthGuard)
export class ConnectionsController {
  constructor(private readonly connectionsService: ConnectionsService) {}

  /** `?projectId=` → only what that project's Connections page lists (project + Common). */
  @Get()
  getAll(@Req() req: AuthenticatedRequest, @Query('projectId') projectId?: string) {
    return this.connectionsService.getConnections(req.authUser.id, projectId || undefined)
  }

  @Get(':id')
  getOne(@Param('id') id: string, @Req() req: AuthenticatedRequest) {
    return this.connectionsService.getConnectionById(id, req.authUser.id)
  }

  @Post()
  create(@Body() dto: CreateConnectionDto, @Req() req: AuthenticatedRequest) {
    return this.connectionsService.createConnection(dto, req.authUser.id)
  }

  @Patch(':id')
  update(@Param('id') id: string, @Body() dto: UpdateConnectionDto, @Req() req: AuthenticatedRequest) {
    return this.connectionsService.updateConnection(id, dto, req.authUser.id)
  }

  // Reassign a connection to a different project, or to "Common" (projectId=null).
  @Patch(':id/project')
  updateProject(
    @Param('id') id: string,
    @Body() dto: UpdateConnectionProjectDto,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.connectionsService.updateConnectionProject(id, dto, req.authUser.id)
  }

  @Get(':id/posthog/event-definitions')
  getPosthogEventDefinitions(@Param('id') id: string, @Req() req: AuthenticatedRequest) {
    return this.connectionsService.getPosthogEventDefinitions(id, req.authUser.id)
  }

  @Get(':id/webhook-keys')
  getWebhookKeys(@Param('id') id: string, @Req() req: AuthenticatedRequest) {
    return this.connectionsService.getWebhookKeys(id, req.authUser.id)
  }

  @Post(':id/webhook-keys')
  createWebhookKey(@Param('id') id: string, @Body() body: { name: string }, @Req() req: AuthenticatedRequest) {
    return this.connectionsService.createWebhookKey(id, body.name, req.authUser.id)
  }

  @Delete(':id/webhook-keys/:keyId')
  @HttpCode(HttpStatus.NO_CONTENT)
  revokeWebhookKey(@Param('id') id: string, @Param('keyId') keyId: string, @Req() req: AuthenticatedRequest) {
    return this.connectionsService.revokeWebhookKey(id, keyId, req.authUser.id)
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(@Param('id') id: string, @Req() req: AuthenticatedRequest) {
    return this.connectionsService.deleteConnection(id, req.authUser.id)
  }
}
