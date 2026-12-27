import type { Period } from '../common/periods'
import { fetchDailyParts, valueOfPeriod } from './chart/metric-by-period'
import type { OverviewJourneyResponse, PeriodFetchContext } from './overview-types'
import { healthFields, type OverviewDeps } from './provider-call'
import { fetchFirstTimeCustomers } from './revenue/first-time-customers'
import { fetchProjectCharges } from './revenue/project-charges'
import { fetchVisitorsTotal } from './traffic/traffic-metrics'

/**
 * Visitors → signups → customers. A step whose tool isn't there is null and
 * named in `missing`; a step whose tool failed is null and named in `failed`.
 *
 * Visitors are people, signups are times the event fired: a signup event
 * sent more than once per person, or from a backend or app the analytics
 * tool doesn't see, can make signups more than visitors. That's left as it
 * is rather than capped, so the numbers still match the tools.
 */
export async function fetchJourney(
  deps: OverviewDeps,
  ctx: PeriodFetchContext,
  range: Period,
): Promise<OverviewJourneyResponse> {
  const stripe = await deps.scope.resolveProjectConnections(ctx.userId, ctx.projectId, 'revenue')
  const { conversionConnectionId, conversionEvent } = ctx.projectSettings
  const signupEvent = conversionConnectionId ? conversionEvent : null

  const missing: OverviewJourneyResponse['missing'] = []
  if (!ctx.provider) missing.push('traffic')
  if (!signupEvent) missing.push('signup_event')
  if (stripe.length === 0) missing.push('stripe')

  const [visitors, signups, customers] = await Promise.all([
    fetchVisitorsTotal(deps, ctx.provider, range.from, range.to, ctx.tz, ctx),
    fetchDailyParts(deps, ctx, 'conversions', range),
    fetchCustomers(deps, stripe, range, ctx.tz),
  ])
  const failed: OverviewJourneyResponse['failed'] = []
  if (ctx.provider && visitors === null) failed.push('traffic')
  if (signupEvent && !signups) failed.push('signup_event')
  if (stripe.length > 0 && customers === null) failed.push('stripe')
  return {
    visitors,
    signups: signups && valueOfPeriod(signups, range),
    customers,
    signupEvent,
    missing,
    failed,
    ...(ctx.provider ? healthFields(ctx.provider, ctx.trafficStatus) : {}),
  }
}

async function fetchCustomers(
  deps: OverviewDeps,
  stripe: { id: string }[],
  range: Period,
  tz: string,
): Promise<number | null> {
  try {
    const charges = await fetchProjectCharges(deps, stripe, range.from, range.to, tz, ' (journey)')
    if (!charges || charges.failed) return null
    return await fetchFirstTimeCustomers(deps, charges.rows, range.from, tz)
  } catch (err) {
    deps.logger.warn(`first-time customers failed: ${String(err)}`)
    return null
  }
}
