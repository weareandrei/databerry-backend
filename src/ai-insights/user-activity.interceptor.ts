import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common'
import type { Observable } from 'rxjs'
import type { AuthUser } from '../auth/supabase-auth.guard'
import { AiInsightsService } from './ai-insights.service'

/**
 * Every signed-in request counts as using Databerry. Runs after the guards,
 * so `authUser` is there on signed-in routes; it never holds a request up.
 */
@Injectable()
export class UserActivityInterceptor implements NestInterceptor {
  constructor(private readonly insights: AiInsightsService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() === 'http') {
      const user = context.switchToHttp().getRequest<{ authUser?: AuthUser }>().authUser
      if (user?.id) void this.insights.touch(user.id, user.email ?? null)
    }
    return next.handle()
  }
}
