import { CanActivate, ExecutionContext, ForbiddenException, Injectable, Logger } from '@nestjs/common'
import { SupabaseService } from '../supabase/supabase.service'
import type { AuthUser } from '../auth/supabase-auth.guard'

/** Lower-cased emails from ADMIN_EMAILS (comma-separated). Empty = nobody is an admin. */
export function adminEmails(): Set<string> {
  return new Set(
    (process.env.ADMIN_EMAILS ?? '')
      .split(',')
      .map(e => e.trim().toLowerCase())
      .filter(Boolean),
  )
}

/**
 * Admins only. Runs after SupabaseAuthGuard, then looks the user up in
 * Supabase Auth (not the token's claims): the email must be on ADMIN_EMAILS
 * and confirmed. Anyone else gets 403.
 */
@Injectable()
export class AdminGuard implements CanActivate {
  private readonly logger = new Logger(AdminGuard.name)

  constructor(private readonly supabaseService: SupabaseService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<{ authUser?: AuthUser }>()
    const id = req.authUser?.id
    const admins = adminEmails()
    if (!id || admins.size === 0) throw new ForbiddenException('Admins only')

    const { data, error } = await this.supabaseService.getClient().auth.admin.getUserById(id)
    const user = data?.user
    const email = user?.email?.toLowerCase()
    if (error || !user || !email || !user.email_confirmed_at || !admins.has(email)) {
      this.logger.warn(`Admin access refused for user ${id}`)
      throw new ForbiddenException('Admins only')
    }
    return true
  }
}
