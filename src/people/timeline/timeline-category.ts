/**
 * What kind of moment an event is on the activity timeline. Drives its
 * colour, its lane and the filter chips.
 */
export type TimelineCategory =
  | 'visit' // a page view
  | 'leave' // a page leave — only used to measure the visit before it
  | 'payment'
  | 'payment_failed'
  | 'customer' // became a paying customer (Stripe)
  | 'signup' // signed up / created an account (custom events)
  | 'event' // any other tracked event

const SIGNUP =
  /sign[\s_-]?up|signed[\s_-]?up|register|create[d]?[\s_-]?account|account[\s_-]?created/i

export function timelineCategory(eventKey: string): TimelineCategory {
  switch (eventKey) {
    case '$pageview':
      return 'visit'
    case '$pageleave':
      return 'leave'
    case 'charge_succeeded':
      return 'payment'
    case 'charge_failed':
      return 'payment_failed'
    case 'customer_created':
      return 'customer'
  }
  return SIGNUP.test(eventKey) ? 'signup' : 'event'
}
