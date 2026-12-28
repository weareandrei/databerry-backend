import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Param,
  Query,
  Req,
  UseGuards,
  HttpCode,
  HttpStatus,
  ParseUUIDPipe,
} from '@nestjs/common'
import { SupabaseAuthGuard } from '../auth/supabase-auth.guard'
import { RequiresDataAccess } from '../billing/data-access.guard'
import { ConnectionsService } from './connections.service'
import type { AuthenticatedRequest } from '../common/types'
import { ValidBody } from '../common/validation/zod.pipe'
import {
  CreateConnectionBody,
  CreateWebhookKeyBody,
  UpdateConnectionBody,
  UpdateConnectionProjectBody,
  UpdateWebhookSettingsBody,
} from './connections.schemas'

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
  getOne(@Param('id', ParseUUIDPipe) id: string, @Req() req: AuthenticatedRequest) {
    return this.connectionsService.getConnectionById(id, req.authUser.id)
  }

  @Post()
  create(
    @ValidBody(CreateConnectionBody) dto: CreateConnectionBody,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.connectionsService.createConnection(dto, req.authUser.id)
  }

  @Patch(':id')
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @ValidBody(UpdateConnectionBody) dto: UpdateConnectionBody,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.connectionsService.updateConnection(id, dto, req.authUser.id)
  }

  // Reassign a connection to a different project, or to "Common" (projectId=null).
  @Patch(':id/project')
  updateProject(
    @Param('id', ParseUUIDPipe) id: string,
    @ValidBody(UpdateConnectionProjectBody) dto: UpdateConnectionProjectBody,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.connectionsService.updateConnectionProject(id, dto, req.authUser.id)
  }

  @RequiresDataAccess()
  @Get(':id/posthog/event-definitions')
  getPosthogEventDefinitions(@Param('id', ParseUUIDPipe) id: string, @Req() req: AuthenticatedRequest) {
    return this.connectionsService.getPosthogEventDefinitions(id, req.authUser.id)
  }

  @Get(':id/webhook-keys')
  getWebhookKeys(@Param('id', ParseUUIDPipe) id: string, @Req() req: AuthenticatedRequest) {
    return this.connectionsService.getWebhookKeys(id, req.authUser.id)
  }

  @Post(':id/webhook-keys')
  createWebhookKey(
    @Param('id', ParseUUIDPipe) id: string,
    @ValidBody(CreateWebhookKeyBody) body: CreateWebhookKeyBody,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.connectionsService.createWebhookKey(id, body.name, req.authUser.id)
  }

  @Delete(':id/webhook-keys/:keyId')
  @HttpCode(HttpStatus.NO_CONTENT)
  revokeWebhookKey(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('keyId') keyId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.connectionsService.revokeWebhookKey(id, keyId, req.authUser.id)
  }

  /** Recent events (newest first), today's use of the daily limit, push on/off. */
  @Get(':id/webhook-events')
  getWebhookEvents(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: AuthenticatedRequest,
    @Query('limit') limit?: string,
  ) {
    const n = Math.min(Math.max(Number.parseInt(limit ?? '', 10) || 50, 1), 200)
    return this.connectionsService.getWebhookEvents(id, req.authUser.id, n)
  }

  @Patch(':id/webhook-settings')
  updateWebhookSettings(
    @Param('id', ParseUUIDPipe) id: string,
    @ValidBody(UpdateWebhookSettingsBody) body: UpdateWebhookSettingsBody,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.connectionsService.updateWebhookSettings(id, req.authUser.id, body)
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(@Param('id', ParseUUIDPipe) id: string, @Req() req: AuthenticatedRequest) {
    return this.connectionsService.deleteConnection(id, req.authUser.id)
  }
}
