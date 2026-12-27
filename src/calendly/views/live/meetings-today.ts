import { Logger } from '@nestjs/common'
import { localMidnightUtc, todayInTz } from '../../../common/tz'
import { CalendlyApiClient } from '../../calendly-api.client'

/** Invitee lists read at once for a meeting list. */
const INVITEE_READS_AT_ONCE = 5

export interface CalendlyMeeting {
  startTime: string
  endTime: string
  name: string
  bookingUri: string
  invitees: { name: string; email: string }[]
  description: string | null
}

// No date → the user's today in `tz` (not UTC's today).
function dayStart(dateStr: string | undefined, tz: string): Date {
  return localMidnightUtc(dateStr ?? todayInTz(tz), tz)
}

function dayAfter(dateStr: string | undefined, tz: string): Date {
  return localMidnightUtc(addOneDay(dateStr ?? todayInTz(tz)), tz)
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

function addOneDay(yyyymmdd: string): string {
  const [y, m, d] = yyyymmdd.split('-').map(n => parseInt(n, 10))
  const next = new Date(Date.UTC(y, m - 1, d + 1))
  return `${next.getUTCFullYear()}-${pad2(next.getUTCMonth() + 1)}-${pad2(next.getUTCDate())}`
}

export async function computeMeetingsRange(
  token: string,
  connectionId: string,
  userUri: string,
  dateFrom?: string,
  dateTo?: string,
  tz: string = 'UTC',
): Promise<string> {
  const events = await getEventsInRange(token, connectionId, userUri, dateFrom, dateTo, tz)
  return String(events.length)
}

export async function computeMeetingsToday(
  token: string,
  connectionId: string,
  userUri: string,
  tz: string = 'UTC',
): Promise<string> {
  return computeMeetingsRange(token, connectionId, userUri, undefined, undefined, tz)
}

export async function getEventsInRange(
  token: string,
  connectionId: string,
  userUri: string,
  dateFrom?: string,
  dateTo?: string,
  tz: string = 'UTC',
): Promise<Record<string, unknown>[]> {
  const min = dayStart(dateFrom, tz)
  const max = dayAfter(dateTo ?? dateFrom, tz)

  return new CalendlyApiClient(token, connectionId).listScheduledEvents({
    userUri,
    minStartTime: min.toISOString(),
    maxStartTime: max.toISOString(),
  })
}

export async function getTodayEvents(
  token: string,
  connectionId: string,
  userUri: string,
  tz: string = 'UTC',
): Promise<Record<string, unknown>[]> {
  return getEventsInRange(token, connectionId, userUri, undefined, undefined, tz)
}

/**
 * calendly_meetings_list
 * Returns full meeting details (with invitees) for all active events in
 * [dateFrom, dateTo]. Day boundaries are evaluated in `tz` (default UTC).
 */
export async function computeMeetingsList(
  token: string,
  connectionId: string,
  userUri: string,
  logger: Logger,
  dateFrom?: string,
  dateTo?: string,
  tz: string = 'UTC',
): Promise<CalendlyMeeting[]> {
  const events = await getEventsInRange(token, connectionId, userUri, dateFrom, dateTo, tz)
  const apiClient = new CalendlyApiClient(token, connectionId)
  const meetings: CalendlyMeeting[] = new Array(events.length)

  // One invitee read per meeting: a few at a time, so a busy month
  // doesn't take one round-trip after another.
  let next = 0
  const worker = async () => {
    for (let i = next++; i < events.length; i = next++) {
      const event = events[i]
      const uri = event.uri as string
      const uuid = uri.split('/').pop()!

      let invitees: { name: string; email: string }[] = []
      try {
        invitees = await apiClient.listInvitees(uuid)
      } catch {
        logger.warn(`Failed to fetch invitees for event ${uuid}`)
      }

      meetings[i] = {
        startTime: event.start_time as string,
        endTime: event.end_time as string,
        name: event.name as string,
        bookingUri: uri,
        invitees,
        description: (event.description ?? null) as string | null,
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(INVITEE_READS_AT_ONCE, events.length) }, worker))

  return meetings
}
