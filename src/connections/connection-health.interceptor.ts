import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common'
import { Observable, catchError, from, mergeMap, throwError } from 'rxjs'
import {
  ConnectionNeedsSetupException,
  IntegrationReauthRequiredException,
  IntegrationUpstreamException,
} from '../common/integration-errors'
import { ConnectionHealthService } from './connection-health.service'

/**
 * Global safety net: any request that fails with one of the typed
 * integration exceptions (they all carry a `connectionId`) records that
 * failure on the connection's health. Covers every live-view endpoint
 * (GA, Calendly, Sentry) without each service having to remember.
 * Background jobs don't pass through here — they call
 * `ConnectionHealthService` directly.
 */
@Injectable()
export class ConnectionHealthInterceptor implements NestInterceptor {
  constructor(private readonly health: ConnectionHealthService) {}

  intercept(_context: ExecutionContext, next: CallHandler): Observable<unknown> {
    return next.handle().pipe(
      catchError((err: unknown) => {
        if (
          err instanceof IntegrationReauthRequiredException ||
          err instanceof IntegrationUpstreamException ||
          err instanceof ConnectionNeedsSetupException
        ) {
          return from(this.health.markFailure(err.connectionId, err)).pipe(
            mergeMap(() => throwError(() => err)),
          )
        }
        return throwError(() => err)
      }),
    )
  }
}
