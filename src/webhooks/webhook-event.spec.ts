import { BadRequestException } from '@nestjs/common'
import { parseWebhookEvent, pushBodyFor, startOfUtcDay } from './webhook-event'

describe('parseWebhookEvent', () => {
  it('reads the documented fields', () => {
    expect(
      parseWebhookEvent({
        event: 'new_customer',
        title: 'New customer: Acme',
        value: 1200,
        currency: 'usd',
        properties: { plan: 'pro' },
      }),
    ).toEqual({
      event: 'new_customer',
      title: 'New customer: Acme',
      value: 1200,
      currency: 'USD',
      properties: { plan: 'pro' },
      notify: true,
    })
  })

  it('keeps old counter/gauge bodies working: no event, other fields become properties', () => {
    expect(parseWebhookEvent({ value: '42', source: 'cron' })).toMatchObject({
      event: 'webhook',
      value: 42,
      properties: { source: 'cron' },
    })
    expect(parseWebhookEvent(undefined)).toMatchObject({ event: 'webhook', properties: {} })
  })

  it('honours notify: false', () => {
    expect(parseWebhookEvent({ event: 'x', notify: false }).notify).toBe(false)
  })

  it.each([
    [{ event: '' }],
    [{ event: 'x'.repeat(101) }],
    [{ value: 'lots' }],
    [{ currency: 'dollars' }],
    [{ properties: [1, 2] }],
    [{ properties: { blob: 'x'.repeat(17_000) } }],
  ])('rejects %j', body => {
    expect(() => parseWebhookEvent(body)).toThrow(BadRequestException)
  })
})

describe('pushBodyFor', () => {
  it('uses the title and formats money', () => {
    expect(pushBodyFor({ event: 'new_customer', title: 'New customer: Acme', value: 1200, currency: 'USD' })).toBe(
      'New customer: Acme · $1,200.00',
    )
  })

  it('falls back to the event name', () => {
    expect(pushBodyFor({ event: 'opportunity_created', title: null, value: null, currency: null })).toBe(
      'Opportunity created',
    )
  })
})

describe('startOfUtcDay', () => {
  it('is midnight UTC', () => {
    expect(startOfUtcDay(new Date('2026-12-21T23:59:00+02:00'))).toBe('2026-12-21T00:00:00.000Z')
  })
})
