import type { Period } from '../../common/periods'
import { dailyRevenue, valueOfPeriod } from '../chart/metric-by-period'
import type { OverviewBestDaysResponse } from '../overview-types'
import type { OverviewDeps } from '../provider-call'
import { fetchProjectCharges } from './project-charges'

/** The days that brought in the most, best first. Days without a payment don't count. */
export async function fetchBestDays(
  deps: OverviewDeps,
  userId: string,
  projectId: string,
  range: Period,
  limit: number,
  tz: string,
): Promise<OverviewBestDaysResponse> {
  const conns = await deps.scope.resolveProjectConnections(userId, projectId, 'revenue')
  const charges = await fetchProjectCharges(deps, conns, range.from, range.to, tz, ' (best days)')
  if (!charges || charges.failed) return { days: [], currency: null }
  const parts = dailyRevenue(charges, tz)
  return {
    days: [...parts.days.keys()]
      .map(date => ({ date, revenue: valueOfPeriod(parts, { from: date, to: date }) ?? 0 }))
      .filter(d => d.revenue > 0)
      .sort((a, b) => b.revenue - a.revenue || b.date.localeCompare(a.date))
      .slice(0, limit),
    currency: charges.currency,
  }
}
