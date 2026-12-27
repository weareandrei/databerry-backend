import { BadRequestException } from '@nestjs/common'
import { WebhooksController } from './webhooks.controller'

const CONN = '11111111-1111-4111-8111-111111111111'
const OTHER_CONN = '22222222-2222-4222-8222-222222222222'
const VIEW = '33333333-3333-4333-8333-333333333333'

const flush = () => new Promise(r => setImmediate(r))

function make(viewConnectionId: string | null) {
  const posthog = { handlePosthogEvent: jest.fn().mockResolvedValue(undefined) }
  const custom = { handleCustomWebhook: jest.fn().mockResolvedValue({ id: 'e1', remainingToday: 999 }) }
  const repo = {
    findViewConnectionId: jest
      .fn()
      .mockResolvedValue({ data: viewConnectionId ? { connection_id: viewConnectionId } : null, error: null }),
  }
  const ctrl = new WebhooksController(custom as never, posthog as never, repo as never)
  return { ctrl, posthog, custom, repo }
}

describe('WebhooksController — PostHog', () => {
  it('re-counts the view when it reads from the connection in the URL', async () => {
    const { ctrl, posthog } = make(CONN)
    expect(ctrl.handlePosthogWebhook(CONN, VIEW, { event: 'signup' })).toEqual({ ok: true })
    await flush()
    expect(posthog.handlePosthogEvent).toHaveBeenCalledWith(CONN, VIEW, { event: 'signup' })
  })

  it('ignores a view id paired with another connection, but still answers 200', async () => {
    const { ctrl, posthog } = make(CONN)
    expect(ctrl.handlePosthogWebhook(OTHER_CONN, VIEW, {})).toEqual({ ok: true })
    await flush()
    expect(posthog.handlePosthogEvent).not.toHaveBeenCalled()
  })

  it('ignores unknown views and junk ids without a database call', async () => {
    const unknown = make(null)
    unknown.ctrl.handlePosthogWebhook(CONN, VIEW, {})
    const junk = make(CONN)
    junk.ctrl.handlePosthogWebhook("1' or '1'='1", VIEW, {})
    await flush()
    expect(unknown.posthog.handlePosthogEvent).not.toHaveBeenCalled()
    expect(junk.repo.findViewConnectionId).not.toHaveBeenCalled()
    expect(junk.posthog.handlePosthogEvent).not.toHaveBeenCalled()
  })
})

describe('WebhooksController — custom', () => {
  it('takes the key from X-API-Key or a Bearer header', async () => {
    const { ctrl, custom } = make(null)
    await ctrl.handleCustomWebhook('w1', 'kwh_a', undefined, {})
    await ctrl.handleCustomWebhook('w1', undefined, 'Bearer kwh_b', {})
    expect(custom.handleCustomWebhook.mock.calls.map(c => c[1])).toEqual(['kwh_a', 'kwh_b'])
  })

  it('400s a call without any key', async () => {
    const { ctrl } = make(null)
    await expect(ctrl.handleCustomWebhook('w1', undefined, 'Basic abc', {})).rejects.toBeInstanceOf(
      BadRequestException,
    )
  })
})
