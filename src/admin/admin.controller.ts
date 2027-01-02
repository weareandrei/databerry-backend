import { Controller, Get, Param, ParseUUIDPipe, Put, UseGuards } from '@nestjs/common'
import { z } from 'zod'
import { SupabaseAuthGuard } from '../auth/supabase-auth.guard'
import { ValidBody } from '../common/validation/zod.pipe'
import { AdminGuard } from './admin.guard'
import { AdminService } from './admin.service'

const SetPlanBody = z.object({ planId: z.string().trim().min(1).max(100) })
type SetPlanBody = z.infer<typeof SetPlanBody>

/** Admin-only: every route needs a signed-in user whose email is on ADMIN_EMAILS. */
@Controller('admin')
@UseGuards(SupabaseAuthGuard, AdminGuard)
export class AdminController {
  constructor(private readonly admin: AdminService) {}

  /** 200 for admins, 403 for everyone else: the app shows the Admin menu item on it. */
  @Get('me')
  me() {
    return { admin: true }
  }

  @Get('users')
  async users() {
    const [users, plans] = await Promise.all([this.admin.users(), this.admin.plans()])
    return { users, plans }
  }

  @Put('users/:id/plan')
  async setPlan(@Param('id', ParseUUIDPipe) id: string, @ValidBody(SetPlanBody) body: SetPlanBody) {
    await this.admin.setPlan(id, body.planId)
    return { ok: true }
  }
}
