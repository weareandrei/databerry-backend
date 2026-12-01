import { timelineCategory } from './timeline-category'
import { toTimelineEvent } from './people-timeline.service'

describe('timelineCategory', () => {
  it.each([
    ['$pageview', 'visit'],
    ['$pageleave', 'leave'],
    ['charge_succeeded', 'payment'],
    ['charge_failed', 'payment_failed'],
    ['customer_created', 'customer'],
    ['user_signed_up', 'signup'],
    ['Sign Up', 'signup'],
    ['account_created', 'signup'],
    ['clicked_cta', 'event'],
  ])('%s → %s', (key, category) => {
    expect(timelineCategory(key)).toBe(category)
  })
})

describe('toTimelineEvent', () => {
  const base = {
    id: 'e1',
    at: '2026-11-30 10:15:00+00',
    personId: 'p1',
    source: 'stripe',
  }

  it('keeps amount and currency for payments', () => {
    expect(
      toTimelineEvent({
        ...base,
        key: 'charge_succeeded',
        label: 'Payment',
        properties: { amount: 2900, currency: 'usd', status: 'succeeded' },
      }),
    ).toEqual({
      id: 'e1',
      at: '2026-11-30T10:15:00.000Z',
      personId: 'p1',
      key: 'charge_succeeded',
      label: 'Payment',
      source: 'stripe',
      category: 'payment',
      amount: 2900,
      currency: 'usd',
    })
  })

  it('falls back to the key as label and picks up path and detail', () => {
    const e = toTimelineEvent({
      ...base,
      source: 'posthog',
      key: 'clicked_cta',
      label: null,
      properties: { path: '/pricing', elementText: 'Start trial' },
    })
    expect(e).toMatchObject({ label: 'clicked_cta', path: '/pricing', detail: 'Start trial' })
  })
})
