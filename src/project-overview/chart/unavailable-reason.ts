import type {
  PeriodFetchContext,
  PrimaryMetric,
  SecondaryMetric,
  UnavailableReason,
} from '../overview-types'
import type { OverviewDeps } from '../provider-call'

/**
 * Why a chart series came back empty, so the chart can say what to do
 * instead of drawing a flat line: connect a tool, pick a signup event, or
 * try again. Only asked once the series is known to be missing.
 */
export async function whyUnavailable(
  deps: Pick<OverviewDeps, 'scope'>,
  ctx: PeriodFetchContext,
  metric: PrimaryMetric | NonNullable<SecondaryMetric>,
  /** The hour chart: PostHog's session times only come by day. */
  hourly = false,
): Promise<UnavailableReason> {
  if (metric === 'revenue') {
    const stripe = await deps.scope.resolveProjectConnections(ctx.userId, ctx.projectId, 'revenue')
    return stripe.length > 0 ? 'failed' : 'not_connected'
  }
  const { conversionConnectionId, conversionEvent } = ctx.projectSettings
  if ((metric === 'conversions' || metric === 'conversion_rate') && !(conversionConnectionId && conversionEvent)) {
    return 'not_set_up'
  }
  // Conversions come from the signup event's own connection.
  if (metric === 'conversions') return 'failed'
  if (!ctx.provider) return 'not_connected'
  if (ctx.provider.type === 'posthog') {
    if (metric === 'bounce_rate') return 'not_supported'
    if (metric === 'avg_session_sec' && hourly) return 'not_supported'
  }
  return 'failed'
}
