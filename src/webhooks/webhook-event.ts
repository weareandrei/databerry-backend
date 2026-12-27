import { BadRequestException } from '@nestjs/common'

/** Calls one webhook accepts per day (UTC). Over it the call gets a 429. */
export const WEBHOOK_DAILY_LIMIT = 1000

/** Largest `properties` object we keep, measured as JSON. */
const MAX_PROPERTIES_BYTES = 16 * 1024

/** Fields with a meaning of their own; everything else goes to `properties`. */
const KNOWN_FIELDS = new Set(['event', 'title', 'value', 'currency', 'properties', 'notify'])

/** One call to `POST /webhooks/custom/:webhookId`, as we store it. */
export interface WebhookEventInput {
  event: string
  title: string | null
  value: number | null
  currency: string | null
  properties: Record<string, unknown>
  /** `false` = save it, but don't send a phone notification for this one. */
  notify: boolean
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/**
 * Reads the body of a webhook call. Everything is optional, so the old
 * counter / gauge callers (which send any JSON) keep working: a body
 * without `event` is stored as event "webhook".
 */
export function parseWebhookEvent(body: unknown): WebhookEventInput {
  const raw = isPlainObject(body) ? body : {}

  let event = 'webhook'
  if (raw.event !== undefined) {
    if (typeof raw.event !== 'string' || raw.event.trim() === '' || raw.event.trim().length > 100) {
      throw new BadRequestException('"event" must be a text of 1–100 characters, like "new_customer".')
    }
    event = raw.event.trim()
  }

  let title: string | null = null
  if (raw.title !== undefined && raw.title !== null) {
    if (typeof raw.title !== 'string' || raw.title.trim().length > 200) {
      throw new BadRequestException('"title" must be a text of up to 200 characters.')
    }
    title = raw.title.trim() || null
  }

  let value: number | null = null
  if (raw.value !== undefined && raw.value !== null && raw.value !== '') {
    const n = typeof raw.value === 'number' ? raw.value : typeof raw.value === 'string' ? Number(raw.value) : NaN
    if (!Number.isFinite(n)) throw new BadRequestException('"value" must be a number, like 1200.')
    value = n
  }

  let currency: string | null = null
  if (raw.currency !== undefined && raw.currency !== null && raw.currency !== '') {
    if (typeof raw.currency !== 'string' || !/^[A-Za-z]{3}$/.test(raw.currency.trim())) {
      throw new BadRequestException('"currency" must be a 3-letter code, like "USD".')
    }
    currency = raw.currency.trim().toUpperCase()
  }

  let properties: Record<string, unknown>
  if (raw.properties !== undefined) {
    if (!isPlainObject(raw.properties)) {
      throw new BadRequestException('"properties" must be an object, like { "plan": "pro" }.')
    }
    properties = raw.properties
  } else {
    properties = Object.fromEntries(Object.entries(raw).filter(([k]) => !KNOWN_FIELDS.has(k)))
  }
  if (Buffer.byteLength(JSON.stringify(properties), 'utf8') > MAX_PROPERTIES_BYTES) {
    throw new BadRequestException('"properties" is too large (16 KB at most).')
  }

  return { event, title, value, currency, properties, notify: raw.notify !== false }
}

/** "new_customer" → "New customer". */
export function humanizeEvent(event: string): string {
  const words = event.replace(/[_\-.]+/g, ' ').replace(/\s+/g, ' ').trim()
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : 'Event'
}

/** "1,200" or, with a currency, "$1,200.00". */
export function formatEventValue(value: number, currency: string | null): string {
  if (currency) {
    try {
      return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(value)
    } catch {
      // Unknown code: fall through to a plain number with the code after it.
      return `${new Intl.NumberFormat('en-US').format(value)} ${currency}`
    }
  }
  return new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }).format(value)
}

/** The phone notification's text: the title (or the event's name), then the value. */
export function pushBodyFor(input: Pick<WebhookEventInput, 'event' | 'title' | 'value' | 'currency'>): string {
  const text = input.title ?? humanizeEvent(input.event)
  return input.value === null ? text : `${text} · ${formatEventValue(input.value, input.currency)}`
}

/** Midnight UTC of today, as an ISO string — where the daily count starts. */
export function startOfUtcDay(now: Date = new Date()): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString()
}
