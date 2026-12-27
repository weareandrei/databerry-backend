import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common'
import { OwnershipService } from '../common/ownership.service'
import { isMissingColumnError } from '../common/schema-compat'
import { isInProjectScope } from '../connections/connection-scope'
import { ProjectsRepository } from '../projects/projects.repository'
import { ProjectSettingsRepository } from './project-settings.repository'

export interface UpdateProjectSettingsDto {
  conversionConnectionId?: string | null
  conversionEvent?: string | null
  keyTiles?: string[] | null
}

export interface ProjectSettings {
  projectId: string
  conversionConnectionId: string | null
  conversionEvent: string | null
  /** Tiles in the project's top row, in order; null = not picked yet. */
  keyTiles: string[] | null
}

@Injectable()
export class ProjectSettingsService {
  private readonly logger = new Logger(ProjectSettingsService.name)

  constructor(
    private readonly projectSettingsRepository: ProjectSettingsRepository,
    private readonly projectsRepository: ProjectsRepository,
    private readonly ownership: OwnershipService,
  ) {}

  async get(projectId: string, userId: string): Promise<ProjectSettings> {
    await this.assertProjectOwner(projectId, userId)

    const { data, error } = await this.projectSettingsRepository.findByProjectId(projectId)
    if (error) throw new Error(error.message)

    if (!data) {
      return {
        projectId,
        conversionConnectionId: null,
        conversionEvent: null,
        keyTiles: null,
      }
    }

    return this.toCamel(data)
  }

  async update(
    projectId: string,
    userId: string,
    dto: UpdateProjectSettingsDto,
  ): Promise<ProjectSettings> {
    await this.assertProjectOwner(projectId, userId)

    const patch: Record<string, unknown> = {
      project_id: projectId,
      updated_at: new Date().toISOString(),
    }
    if (dto.conversionConnectionId !== undefined) {
      // The conversion connection is later used to query the provider with
      // its stored credentials, so it must be one of the user's own
      // connections and eligible for this project (scoped to it, or Common).
      if (dto.conversionConnectionId) {
        const conn = await this.ownership.getOwnedConnection(dto.conversionConnectionId, userId)
        if (!isInProjectScope(conn.project_id, projectId, 'list')) {
          throw new BadRequestException(
            'Connection is scoped to a different project and is not eligible for this project',
          )
        }
      }
      patch.conversion_connection_id = dto.conversionConnectionId
    }
    if (dto.conversionEvent !== undefined) patch.conversion_event = dto.conversionEvent
    if (dto.keyTiles !== undefined) patch.key_tiles = dto.keyTiles

    const { data, error } = await this.projectSettingsRepository.upsert(patch)
    if (error) {
      if (dto.keyTiles !== undefined && isMissingColumnError(error)) {
        throw new ServiceUnavailableException(
          'Tiles can’t be saved yet: the database is missing project_settings.key_tiles (scripts/2026-12-project-key-tiles.sql)',
        )
      }
      throw new Error(error.message)
    }
    this.logger.log(`  ✓ project_settings upserted for ${projectId}`)
    return this.toCamel(data)
  }

  private async assertProjectOwner(projectId: string, userId: string) {
    const { data, error } = await this.projectsRepository.findOwnerId(projectId)
    if (error) throw new Error(error.message)
    if (!data || data.user_id !== userId) {
      throw new ForbiddenException('Project not found')
    }
  }

  private toCamel(row: Record<string, unknown>): ProjectSettings {
    return {
      projectId: row.project_id as string,
      conversionConnectionId: (row.conversion_connection_id as string | null) ?? null,
      conversionEvent: (row.conversion_event as string | null) ?? null,
      // Absent until scripts/2026-12-project-key-tiles.sql has been run.
      keyTiles: (row.key_tiles as string[] | null | undefined) ?? null,
    }
  }
}
