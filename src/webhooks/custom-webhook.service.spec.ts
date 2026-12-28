import { HttpException, UnauthorizedException } from '@nestjs/common'
import { createHash } from 'crypto'
import { CustomWebhookService } from './custom-webhook.service'

const KEY = 'kwh_test'

function makeService(
  overrides: Record<string, jest.Mock> = {},
  webhookRow: Record<string, unknown> = {},
  dataAccess?: { canUseConnectionType: jest.Mock },
) {
  const repo = {
    findByWebhookId: jest
      .fn()
      .mockResolvedValue({ data: { connection_id: 'c1', ...webhookRow }, error: null }),
    findValidKey: jest.fn(async (_c: string, hash: string) => ({
      data: hash === createHash('sha256').update(KEY).digest('hex') ? { id: 'k1' } : null,
    })),
    countEventsSince: jest.fn().mockResolvedValue({ count: 3, error: null }),
    insertEvent: jest.fn().mockResolvedValue({ data: { id: 'e1' }, error: null }),
    findConnection: jest
      .fn()
      .mockResolvedValue({ data: { user_id: 'u1', name: 'Tameen hook', project_id: 'p1' } }),
    findProjectName: jest.fn().mockResolvedValue({ data: { name: 'Tameen' } }),
    ...overrides,
  }
  const views = { findByConnectionId: jest.fn().mockResolvedValue({ data: [] }) }
  const push = { sendToUser: jest.fn().mockResolvedValue(1) }
  const svc = new CustomWebhookService(repo as never, views as never, {} as never, push as never, dataAccess as never)
  return { svc, repo, push }
}

const flush = () => new Promise(r => setImmediate(r))

describe('CustomWebhookService.handleCustomWebhook', () => {
  it('acknowledges but records nothing for a paused account or a plan without the API', async () => {
    const dataAccess = { canUseConnectionType: jest.fn().mockResolvedValue(false) }
    const { svc, repo, push } = makeService({}, {}, dataAccess)
    const out = await svc.handleCustomWebhook('w1', KEY, { event: 'new_customer', title: 'x' })
    expect(out).toEqual({ id: null, remainingToday: null, ignored: 'DATA_PAUSED' })
    expect(dataAccess.canUseConnectionType).toHaveBeenCalledWith('u1', 'webhook')
    expect(repo.insertEvent).not.toHaveBeenCalled()
    await flush()
    expect(push.sendToUser).not.toHaveBeenCalled()
  })

  it('still refuses a wrong key before looking at the plan', async () => {
    const dataAccess = { canUseConnectionType: jest.fn().mockResolvedValue(false) }
    const { svc } = makeService({}, {}, dataAccess)
    await expect(svc.handleCustomWebhook('w1', 'nope', {})).rejects.toBeInstanceOf(UnauthorizedException)
    expect(dataAccess.canUseConnectionType).not.toHaveBeenCalled()
  })

  it('saves the event, pushes to the owner and reports what is left today', async () => {
    const { svc, repo, push } = makeService()
    const out = await svc.handleCustomWebhook('w1', KEY, {
      event: 'new_customer',
      title: 'New customer: Acme',
      value: 1200,
      currency: 'USD',
    })
    expect(out).toEqual({ id: 'e1', remainingToday: 996 })
    expect(repo.insertEvent).toHaveBeenCalledWith(
      expect.objectContaining({ connection_id: 'c1', event: 'new_customer', value: 1200 }),
    )
    await flush()
    expect(push.sendToUser).toHaveBeenCalledWith('u1', {
      title: 'Tameen',
      body: 'New customer: Acme · $1,200.00',
      data: { type: 'webhook_event', connectionId: 'c1', projectId: 'p1' },
    })
  })

  it('refuses a wrong key', async () => {
    const { svc, repo } = makeService()
    await expect(svc.handleCustomWebhook('w1', 'nope', {})).rejects.toBeInstanceOf(UnauthorizedException)
    expect(repo.insertEvent).not.toHaveBeenCalled()
  })

  it("refuses another webhook's valid key, and an unknown webhook id", async () => {
    const otherKeyHash = createHash('sha256').update('kwh_other').digest('hex')
    const { svc, repo } = makeService({
      // The key exists, but for connection c2 — the lookup is scoped to c1.
      findValidKey: jest.fn(async (connectionId: string, hash: string) => ({
        data: connectionId === 'c2' && hash === otherKeyHash ? { id: 'k2' } : null,
      })),
    })
    await expect(svc.handleCustomWebhook('w1', 'kwh_other', {})).rejects.toBeInstanceOf(UnauthorizedException)
    expect(repo.findValidKey).toHaveBeenCalledWith('c1', otherKeyHash)

    const unknown = makeService({ findByWebhookId: jest.fn().mockResolvedValue({ data: null, error: null }) })
    await expect(unknown.svc.handleCustomWebhook('nope', KEY, {})).rejects.toBeInstanceOf(UnauthorizedException)
    expect(unknown.repo.findValidKey).not.toHaveBeenCalled()
  })

  it('rejects an oversized properties object before saving (16 KB)', async () => {
    const { svc, repo } = makeService()
    await expect(
      svc.handleCustomWebhook('w1', KEY, { event: 'x', properties: { blob: 'a'.repeat(17_000) } }),
    ).rejects.toThrow(/too large/)
    expect(repo.insertEvent).not.toHaveBeenCalled()
  })

  it('answers 429 after 1,000 calls today, without saving', async () => {
    const { svc, repo } = makeService({
      countEventsSince: jest.fn().mockResolvedValue({ count: 1000, error: null }),
    })
    const err = await svc.handleCustomWebhook('w1', KEY, { event: 'x' }).catch(e => e)
    expect(err).toBeInstanceOf(HttpException)
    expect((err as HttpException).getStatus()).toBe(429)
    expect(repo.insertEvent).not.toHaveBeenCalled()
  })

  it('sends no push when the webhook has notifications off, or the call says notify: false', async () => {
    const off = makeService({}, { push_notifications: false })
    await off.svc.handleCustomWebhook('w1', KEY, { event: 'x' })
    const quiet = makeService()
    await quiet.svc.handleCustomWebhook('w1', KEY, { event: 'x', notify: false })
    await flush()
    expect(off.push.sendToUser).not.toHaveBeenCalled()
    expect(quiet.push.sendToUser).not.toHaveBeenCalled()
  })

  it('still works before the SQL script ran: nothing saved, nothing limited', async () => {
    const { svc, repo } = makeService({
      countEventsSince: jest
        .fn()
        .mockResolvedValue({ count: null, error: { code: 'PGRST205', message: 'missing' } }),
    })
    await expect(svc.handleCustomWebhook('w1', KEY, { event: 'x' })).resolves.toEqual({
      id: null,
      remainingToday: null,
    })
    expect(repo.insertEvent).not.toHaveBeenCalled()
  })
})
