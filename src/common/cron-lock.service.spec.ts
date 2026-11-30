import { CronLockService } from './cron-lock.service'
import type { SupabaseService } from '../supabase/supabase.service'

function serviceWith(rpc: jest.Mock) {
  return new CronLockService({ getClient: () => ({ rpc }) } as unknown as SupabaseService)
}

describe('CronLockService.runExclusive', () => {
  it('skips a tick while the previous run is still going in this process', async () => {
    const rpc = jest.fn().mockResolvedValue({ data: null, error: { code: 'PGRST202', message: 'missing' } })
    const svc = serviceWith(rpc)
    let release!: () => void
    const first = svc.runExclusive('job', 60, () => new Promise<void>(r => (release = r)))
    await new Promise(r => setImmediate(r))
    await expect(svc.runExclusive('job', 60, async () => undefined)).resolves.toBe(false)
    release()
    await expect(first).resolves.toBe(true)
    await expect(svc.runExclusive('job', 60, async () => undefined)).resolves.toBe(true)
  })

  it('skips when another instance holds the lease, and releases its own lease', async () => {
    const rpc = jest.fn().mockResolvedValueOnce({ data: null, error: null })
    const svc = serviceWith(rpc)
    const fn = jest.fn(async () => undefined)
    await expect(svc.runExclusive('job', 60, fn)).resolves.toBe(false)
    expect(fn).not.toHaveBeenCalled()

    rpc.mockReset()
    rpc.mockResolvedValueOnce({ data: true, error: null }).mockResolvedValueOnce({ data: null, error: null })
    await expect(svc.runExclusive('job', 60, fn)).resolves.toBe(true)
    expect(rpc.mock.calls[1][0]).toBe('release_cron_lock')
  })
})
