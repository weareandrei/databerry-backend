import type { PolarRevenueService } from '../polar-revenue/polar-revenue.service'
import type { Logger } from '@nestjs/common'
import type { ConnectionsRepository } from '../connections/connections.repository'
import type { ConnectionHealthService } from '../connections/connection-health.service'
import type { ConnectionScopeService } from '../connections/connection-scope'
import type { StripeRepository } from '../stripe/stripe.repository'
import type { GoogleAnalyticsOAuthService } from '../google-analytics/connection/oauth'
import type { PosthogCredentialsService } from '../posthog/connection/credentials'
import type {
  OverviewProviderHealth,
  OverviewProviderStatus,
  ProviderCall,
  TrafficProvider,
} from './overview-types'

/**
 * The collaborators the overview helpers need — handed over by
 * `ProjectOverviewService` (which owns the injected instances and the
 * logger) so the per-provider / revenue modules can stay plain functions.
 */
export interface OverviewDeps {
  logger: Logger
  health: ConnectionHealthService
  gaOAuthService: GoogleAnalyticsOAuthService
  posthogCredentialsService: PosthogCredentialsService
  connectionsRepository: ConnectionsRepository
  stripeRepository: StripeRepository
  scope: ConnectionScopeService
  /** Polar as a revenue source; absent in tests and scripts that don't need it. */
  polar?: PolarRevenueService
}

/**
 * Run one call against a provider connection: record the outcome on
 * the connection's health and turn a throw into `{ ok: false, status }`
 * so the caller can report *why* data is missing instead of returning
 * an empty result that reads as "nothing connected".
 */
export async function callProvider<T>(
  deps: Pick<OverviewDeps, 'health' | 'logger'>,
  connectionId: string,
  work: () => Promise<T>,
): Promise<ProviderCall<T>> {
  try {
    const value = await work()
    await deps.health.markOk(connectionId)
    return { ok: true, value }
  } catch (err) {
    deps.logger.warn(`provider call failed (connection=${connectionId}): ${String(err)}`)
    const status = await deps.health.markFailure(connectionId, err)
    return { ok: false, status }
  }
}

/** `callProvider` for the chart's traffic provider: also folds the outcome into `ctx.trafficStatus`. */
export async function callTraffic<T>(
  deps: Pick<OverviewDeps, 'health' | 'logger'>,
  ctx: { trafficStatus: OverviewProviderStatus | null },
  connectionId: string,
  work: () => Promise<T>,
): Promise<ProviderCall<T>> {
  const res = await callProvider(deps, connectionId, work)
  if (!res.ok) {
    if (ctx.trafficStatus === null || ctx.trafficStatus === 'ok') ctx.trafficStatus = res.status
  } else if (ctx.trafficStatus === null) {
    ctx.trafficStatus = 'ok'
  }
  return res
}

/** `providerStatus` / `providerConnectionId` fields for a response. */
export function healthFields(
  provider: TrafficProvider,
  status: OverviewProviderStatus | null | undefined,
): OverviewProviderHealth {
  return {
    providerConnectionId: provider.connectionId,
    ...(status ? { providerStatus: status } : {}),
  }
}
