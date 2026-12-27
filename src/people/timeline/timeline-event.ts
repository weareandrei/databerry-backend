import { timelineCategory, type TimelineCategory } from './timeline-category'

export interface TimelineEvent {
  id: string
  /** ISO timestamp. */
  at: string
  personId: string
  key: string
  label: string
  source: string
  category: TimelineCategory
  /** Page path for visits and page-bound events. */
  path?: string
  /** Minor units, as the source reports it (Stripe cents). */
  amount?: number
  currency?: string
  /** Clicked element text / login method — a short extra line. */
  detail?: string
}

export function toTimelineEvent(row: {
  id: string
  at: string
  personId: string
  properties: Record<string, unknown> | null
  key: string
  label: string | null
  source: string
}): TimelineEvent {
  const props = row.properties ?? {}
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
  const event: TimelineEvent = {
    id: row.id,
    at: new Date(row.at).toISOString(),
    personId: row.personId,
    key: row.key,
    label: row.label ?? row.key,
    source: row.source,
    category: timelineCategory(row.key),
  }
  const path = str(props.path)
  if (path) event.path = path
  if (typeof props.amount === 'number') event.amount = props.amount
  const currency = str(props.currency)
  if (currency) event.currency = currency
  const detail = str(props.elementText) ?? str(props.method)
  if (detail) event.detail = detail
  return event
}
