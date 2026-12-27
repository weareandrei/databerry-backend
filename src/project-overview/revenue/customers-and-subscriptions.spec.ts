import { countFirstTimeCustomers } from './first-time-customers'
import { summarizeSubscriptions, type StoredSubscription } from './subscriptions'

describe('countFirstTimeCustomers', () => {
  it('leaves out people who paid before', () => {
    expect(countFirstTimeCustomers(['a', 'b', 'c'], new Set(['b']), new Map())).toBe(2)
  })

  it('counts customers with one email as one person', () => {
    const emails = new Map([
      ['a', 'x@x.co'],
      ['b', 'x@x.co'],
      ['c', 'y@y.co'],
    ])
    expect(countFirstTimeCustomers(['a', 'b', 'c'], new Set(), emails)).toBe(2)
    // One of them paid before, so the person isn't new.
    expect(countFirstTimeCustomers(['a', 'b', 'c'], new Set(['b']), emails)).toBe(1)
  })
})

describe('summarizeSubscriptions', () => {
  const start = new Date('2026-04-01T00:00:00Z')
  const end = new Date('2026-05-01T00:00:00Z')
  const sub = (over: Partial<StoredSubscription>): StoredSubscription => ({
    status: 'active',
    created: '2026-01-01T00:00:00Z',
    cancelledAt: null,
    monthlyCents: 1000,
    currency: 'usd',
    ...over,
  })
  const sum = (...subs: StoredSubscription[]) => summarizeSubscriptions(subs, 'usd', start, end)

  it('tells new, kept and cancelled subscriptions apart', () => {
    expect(
      sum(
        sub({}),
        sub({ created: '2026-04-10T00:00:00Z', monthlyCents: 500 }),
        sub({ status: 'canceled', cancelledAt: '2026-04-15T00:00:00Z', monthlyCents: 300 }),
      ),
    ).toEqual({
      mrrCents: 1500,
      previousMrrCents: 1300,
      subscribers: 2,
      previousSubscribers: 2,
      cancelled: 1,
    })
  })

  it('counts a cancelled one that runs out later as both subscriber and cancelled', () => {
    expect(sum(sub({ cancelledAt: '2026-04-20T00:00:00Z' }))).toEqual({
      mrrCents: 1000,
      previousMrrCents: 1000,
      subscribers: 1,
      previousSubscribers: 1,
      cancelled: 1,
    })
  })

  it('counts cancellations only inside the range, and one that lapsed only before', () => {
    const totals = sum(
      sub({ status: 'canceled', cancelledAt: '2026-05-02T00:00:00Z' }),
      sub({ status: 'past_due' }),
    )
    expect(totals).toEqual({
      mrrCents: 0,
      previousMrrCents: 2000,
      subscribers: 0,
      previousSubscribers: 2,
      cancelled: 0,
    })
  })

  it('adds up one currency but counts everybody', () => {
    expect(sum(sub({}), sub({ currency: 'eur' }))).toMatchObject({ mrrCents: 1000, subscribers: 2 })
  })
})
