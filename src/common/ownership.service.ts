import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common'
import { SupabaseService } from '../supabase/supabase.service'

/**
 * Ownership checks for ids a client sends on CREATE / re-parent paths.
 *
 * The backend talks to Supabase with the service-role key, so RLS is
 * bypassed and nothing at the DB layer stops a row from pointing at
 * another user's project / folder / connection. Every write that takes
 * a foreign id from the request body must run it through one of these
 * first. Each method throws a 404 (not 403) so callers can't probe for
 * the existence of other users' ids.
 *
 * Provided per-module (it only depends on the global SupabaseService),
 * which avoids the ProjectsModule ↔ ViewsModule import cycle a
 * ProjectsRepository-based check would create.
 */
@Injectable()
export class OwnershipService {
  constructor(private readonly supabaseService: SupabaseService) {}

  async assertProject(projectId: string | null | undefined, userId: string): Promise<void> {
    if (!projectId) throw new BadRequestException('projectId is required')
    const { data, error } = await this.supabaseService
      .getClient()
      .from('projects')
      .select('id')
      .eq('id', projectId)
      .eq('user_id', userId)
      .maybeSingle()
    if (error) throw new Error(error.message)
    if (!data) throw new NotFoundException('Project not found')
  }

  /**
   * Folder must belong to the user AND (when `projectId` is given) live in
   * that project — otherwise a view/folder could be filed under a folder
   * from a different project.
   */
  async assertFolder(folderId: string, userId: string, projectId?: string): Promise<void> {
    const { data, error } = await this.supabaseService
      .getClient()
      .from('folders')
      .select('id, project_id')
      .eq('id', folderId)
      .eq('user_id', userId)
      .maybeSingle()
    if (error) throw new Error(error.message)
    if (!data) throw new NotFoundException('Folder not found')
    if (projectId && data.project_id !== projectId) {
      throw new BadRequestException('Folder belongs to a different project')
    }
  }

  /**
   * Connection must belong to the user. Returns its `type` and
   * `project_id` so callers can apply type / project-eligibility rules.
   */
  async getOwnedConnection(
    connectionId: string,
    userId: string,
  ): Promise<{ id: string; type: string; project_id: string | null }> {
    const { data, error } = await this.supabaseService
      .getClient()
      .from('connections')
      .select('id, type, project_id')
      .eq('id', connectionId)
      .eq('user_id', userId)
      .maybeSingle()
    if (error) throw new Error(error.message)
    if (!data) throw new NotFoundException('Connection not found')
    return data as { id: string; type: string; project_id: string | null }
  }
}
