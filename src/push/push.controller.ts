import { Controller, Delete, HttpCode, HttpStatus, Post, Req, UseGuards } from '@nestjs/common'
import { SupabaseAuthGuard } from '../auth/supabase-auth.guard'
import type { AuthenticatedRequest } from '../common/types'
import { ValidBody } from '../common/validation/zod.pipe'
import { RegisterPushTokenBody, RemovePushTokenBody } from './push.schemas'
import { PushService } from './push.service'

/** The mobile app registers (and on sign-out removes) the phone's push token. */
@Controller('push-tokens')
@UseGuards(SupabaseAuthGuard)
export class PushController {
  constructor(private readonly pushService: PushService) {}

  @Post()
  @HttpCode(HttpStatus.NO_CONTENT)
  register(
    @ValidBody(RegisterPushTokenBody) body: RegisterPushTokenBody,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.pushService.registerToken(req.authUser.id, body.token, body.platform ?? null)
  }

  @Delete()
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(
    @ValidBody(RemovePushTokenBody) body: RemovePushTokenBody,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.pushService.removeToken(req.authUser.id, body.token)
  }
}
