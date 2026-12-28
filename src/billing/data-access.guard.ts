import {
  applyDecorators,
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  SetMetadata,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common'
import { Reflector } from '@nestjs/core'
import { SupabaseAuthGuard, verifyAccessToken, type AuthUser } from '../auth/supabase-auth.guard'
import { SupabaseService } from '../supabase/supabase.service'
import { dataPausedPayload } from './data-access'
import { DataAccessService } from './data-access.service'

const ALLOW_PAUSED = 'databerry:allowWhenDataPaused'

/**
 * Refuses provider-data routes for accounts whose data is paused (no paid
 * plan, no running trial): HTTP 402
 * `{ statusCode: 402, error: 'DATA_PAUSED', reason, message }`.
 *
 * Signs the request in itself when it runs before `SupabaseAuthGuard`
 * (class-level guards run before method-level ones), so it works whatever
 * order the guards end up in.
 */
@Injectable()
export class DataAccessGuard implements CanActivate {
  constructor(
    private readonly dataAccess: DataAccessService,
    private readonly supabase: SupabaseService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (this.reflector.getAllAndOverride<boolean>(ALLOW_PAUSED, [context.getHandler(), context.getClass()])) {
      return true
    }
    const request = context
      .switchToHttp()
      .getRequest<{ headers: Record<string, string | undefined>; authUser?: AuthUser }>()
    if (!request.authUser) {
      const header = request.headers['authorization']
      if (!header?.startsWith('Bearer ')) throw new UnauthorizedException('Missing bearer token')
      request.authUser = await verifyAccessToken(header.slice(7), this.supabase)
    }
    const access = await this.dataAccess.forUser(request.authUser.id)
    if (!access.active) throw new HttpException(dataPausedPayload(access), HttpStatus.PAYMENT_REQUIRED)
    return true
  }
}

/**
 * Signed-in route that pulls new data from the user's tools: 402 while the
 * account's data is paused. Use on a controller or a single route.
 */
export function RequiresDataAccess() {
  return applyDecorators(UseGuards(SupabaseAuthGuard, DataAccessGuard))
}

/** Exempts one route of a `@RequiresDataAccess()` controller (it only reads what's stored). */
export function AllowWhenDataPaused() {
  return SetMetadata(ALLOW_PAUSED, true)
}
