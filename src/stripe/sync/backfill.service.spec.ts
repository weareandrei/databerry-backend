process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
import { Logger } from '@nestjs/common'
import { StripeBackfillService, backfillWindows } from './backfill.service'
import { ensureSyncedThrough } from './ensure-synced.helper'

jest.mock('./ensure-synced.helper', () => ({
  ensureSyncedThrough: jest.fn(),
}))
const sync = ensureSyncedThrough as jest.MockedFunction<typeof ensureSyncedThrough>

const DAY = 86_400
const NOW = 1_770_000_000
const SINCE = NOW - 90 * DAY

describe('backfillWindows', () => {
  it('fresh account: 90 days in week slices, newest first, no gaps', () => {
    const w = backfillWindows(SINCE, NOW, null, null)
    expect(w).toHaveLength(13)
    expect(w[0]).toEqual({ since: NOW - 7 * DAY, until: NOW, movesThrough: true })
    expect(w[w.length - 1].since).toBe(SINCE)
    for (let i = 1; i < w.length; i++) expect(w[i].until).toBe(w[i - 1].since)
  })

  it('resumed run: the gap since the last sync, then on from where it stopped', () => {
    const through = NOW - 30 * DAY
    const lastSynced = NOW - 2 * 3600
    const w = backfillWindows(SINCE, NOW, through, lastSynced)
    expect(w[0]).toEqual({ since: lastSynced, until: NOW, movesThrough: false })
    expect(w[1].until).toBe(through)
    expect(w[w.length - 1].since).toBe(SINCE)
    // 60 remaining days → 9 slices (8 full weeks + 4 days).
    expect(w).toHaveLength(1 + 9)
  })

  it('already reached the start: only the recent gap is left', () => {
    const w = backfillWindows(SINCE, NOW, SINCE - DAY, NOW - 60)
    expect(w).toEqual([{ since: NOW - 60, until: NOW, movesThrough: false }])
  })
})

describe('StripeBackfillService.backfillAccount', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
    sync.mockReset()
    sync.mockResolvedValue({ chargeCount: 10, missingPermissions: [] })
    jest.spyOn(Date, 'now').mockReturnValue(NOW * 1000)
  })
  afterEach(() => jest.restoreAllMocks())

  function build(account: Record<string, unknown>) {
    const updates: Record<string, unknown>[] = []
    let startedAt: string | null = null
    const repo = {
      findBackfillStatusAndStartedAt: jest.fn(async () => ({
        data: { backfill_status: account.backfill_status, backfill_started_at: startedAt },
      })),
      findAccountStatus: jest.fn(async () => ({ data: account })),
      updateAccount: jest.fn(async (_id: string, u: Record<string, unknown>) => {
        updates.push(u)
        if ('backfill_started_at' in u) startedAt = u.backfill_started_at as string | null
        return { error: null }
      }),
    }
    const jobs = { register: jest.fn() }
    const service = new StripeBackfillService(
      repo as never,
      {} as never,
      {} as never,
      jobs as never,
      {} as never,
    )
    return { service, updates, setStartedAt: (v: string) => (startedAt = v) }
  }

  it('fresh: heavy passes once, then charges a week at a time, moving backfilled_through back', async () => {
    const { service, updates } = build({ backfill_status: 'pending' })
    await service.backfillAccount('acct_1', { exclusive: true })

    expect(sync).toHaveBeenCalledTimes(13)
    expect(sync.mock.calls[0][4]).toMatchObject({ includeProducts: true, includeSubscriptions: true })
    expect(sync.mock.calls[1][4]).toMatchObject({ bumpLastSynced: false })
    const throughs = updates.flatMap(u => (u.backfilled_through ? [u.backfilled_through] : []))
    expect(throughs).toHaveLength(13)
    expect(throughs[throughs.length - 1]).toBe(new Date(SINCE * 1000).toISOString())
    expect(updates[updates.length - 1]).toMatchObject({ backfill_status: 'complete' })
  })

  it('a failure keeps the progress made, so the retry resumes instead of restarting', async () => {
    sync
      .mockResolvedValueOnce({ chargeCount: 1, missingPermissions: [] })
      .mockResolvedValueOnce({ chargeCount: 1, missingPermissions: [] })
      .mockRejectedValueOnce(new Error('Stripe 500: boom'))
    const { service, updates } = build({ backfill_status: 'pending' })
    await expect(service.backfillAccount('acct_1', { exclusive: true })).rejects.toThrow('boom')
    const throughs = updates.flatMap(u => (u.backfilled_through ? [u.backfilled_through] : []))
    expect(throughs).toEqual([
      new Date((NOW - 7 * DAY) * 1000).toISOString(),
      new Date((NOW - 14 * DAY) * 1000).toISOString(),
    ])
    expect(updates[updates.length - 1]).toMatchObject({
      backfill_status: 'error',
      backfill_error: 'Stripe 500: boom',
    })
  })

  it('stops when a newer run has re-claimed the account', async () => {
    const { service, setStartedAt } = build({ backfill_status: 'pending' })
    sync.mockImplementationOnce(async () => {
      setStartedAt('2099-01-01T00:00:00.000Z')
      return { chargeCount: 1, missingPermissions: [] }
    })
    await service.backfillAccount('acct_1', { exclusive: true })
    expect(sync).toHaveBeenCalledTimes(1)
  })
})
