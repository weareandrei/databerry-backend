import { Controller, Get, Put, Req, UseGuards } from '@nestjs/common'
import { SupabaseAuthGuard } from '../auth/supabase-auth.guard'
import { UserSettingsService } from './user-settings.service'
import { UpdateUserSettingsBody } from './user-settings.schemas'
import type { AuthenticatedRequest } from '../common/types'
import { ValidBody } from '../common/validation/zod.pipe'

@UseGuards(SupabaseAuthGuard)
@Controller('user-settings')
export class UserSettingsController {
  constructor(private readonly userSettingsService: UserSettingsService) {}

  @Get()
  async get(@Req() req: AuthenticatedRequest) {
    return this.userSettingsService.get(req.authUser.id)
  }

  @Put()
  async update(
    @ValidBody(UpdateUserSettingsBody) dto: UpdateUserSettingsBody,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.userSettingsService.update(req.authUser.id, dto)
  }
}
