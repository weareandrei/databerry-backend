process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

import { BadRequestException } from '@nestjs/common'
/* eslint-disable-next-line @typescript-eslint/no-require-imports */
const { ProjectOverviewController } = require('./project-overview.controller') as typeof import('./project-overview.controller')

const req = { authUser: { id: 'u' } } as never
const P = '11111111-1111-1111-1111-111111111111'

function make() {
  const service = {
    fetchChart: jest.fn(async () => 'mode'),
    fetchPeriodChart: jest.fn(async () => 'period'),
    fetchHourChart: jest.fn(async () => 'hour'),
    fetchNumbers: jest.fn(async () => 'numbers'),
    fetchInsights: jest.fn(async () => 'insights'),
    fetchWorkspaceTotals: jest.fn(async () => 'totals'),
    fetchWorkspaceTotalsWithPrevious: jest.fn(async () => 'with-previous'),
    fetchSources: jest.fn(async () => 'sources'),
    fetchCampaigns: jest.fn(async () => 'campaigns'),
  }
  return { service, controller: new ProjectOverviewController(service as never) }
}

describe('ProjectOverviewController', () => {
  describe('chart', () => {
    const chart = (
      c: InstanceType<typeof ProjectOverviewController>,
      q: Partial<Record<'from' | 'to' | 'mode' | 'primary' | 'secondary' | 'tz' | 'size', string>>,
    ) =>
      c.chart(P, q.from ?? '2026-12-21', q.to ?? '2026-12-23', q.mode as never, 'primary' in q ? q.primary : 'visitors', q.secondary, q.tz, q.size, req)

    it('turns down an unknown metric instead of drawing another one', async () => {
      const { controller } = make()
      await expect(chart(controller, { primary: 'visitorz', size: 'day' })).rejects.toThrow(BadRequestException)
      await expect(chart(controller, { primary: undefined as never, size: 'day' })).rejects.toThrow(BadRequestException)
      await expect(chart(controller, { secondary: 'bounce', size: 'day' })).rejects.toThrow(/secondaryMetric/)
      await expect(chart(controller, { mode: 'hourly' })).rejects.toThrow(/mode/)
      await expect(chart(controller, { size: 'quarter' })).rejects.toThrow(/bucketSize/)
    })

    it('reads "none" and "null" as no second line', async () => {
      const { controller, service } = make()
      await chart(controller, { secondary: 'none', size: 'day' })
      await chart(controller, { secondary: 'null', size: 'day' })
      expect(service.fetchPeriodChart.mock.calls.map(c => (c as unknown[])[5])).toEqual([null, null])
    })

    it('needs both dates the right way round, at most a year apart, on every path', async () => {
      const { controller } = make()
      for (const size of ['hour', 'day', undefined]) {
        const mode = size ? undefined : 'weekly'
        await expect(chart(controller, { size, mode, from: '2026-12-23', to: '2026-12-21' })).rejects.toThrow(/after/)
        await expect(chart(controller, { size, mode, from: undefined as never, to: '' })).rejects.toThrow(/required/)
        await expect(chart(controller, { size, mode, from: '2020-01-01', to: '2026-12-23' })).rejects.toThrow(/366/)
      }
    })

    it('takes a whole leap year', async () => {
      const { controller, service } = make()
      await chart(controller, { size: 'month', from: '2028-01-01', to: '2028-12-31' })
      expect(service.fetchPeriodChart).toHaveBeenCalled()
    })

    it('sends the hour chart the first day, in a real timezone', async () => {
      const { controller, service } = make()
      expect(await chart(controller, { size: 'hour', from: '2026-12-23', to: '2026-12-23', tz: 'Not/AZone' })).toBe('hour')
      expect(service.fetchHourChart).toHaveBeenCalledWith('u', P, '2026-12-23', 'visitors', null, 'UTC')
    })
  })

  it('passes ?period= on to the comparisons and turns down unknown ones', async () => {
    const { controller, service } = make()
    await controller.numbers(P, '2026-12-21', '2026-12-23', undefined, 'UTC', 'week', req)
    expect((service.fetchNumbers.mock.calls[0] as unknown[])[5]).toBe('week')
    await controller.workspaceTotals('2026-12-01', '2026-12-23', 'UTC', 'true', 'month', req)
    expect((service.fetchWorkspaceTotalsWithPrevious.mock.calls[0] as unknown[])[3]).toBe('month')
    await controller.insights('2026-12-01', '2026-12-23', 'UTC', undefined, req)
    expect((service.fetchInsights.mock.calls[0] as unknown[])[3]).toBeUndefined()
    await expect(controller.numbers(P, '2026-12-21', '2026-12-23', undefined, 'UTC', 'quarter', req)).rejects.toThrow(/period/)
  })

  it('checks the range on the panels and campaigns too', async () => {
    const { controller } = make()
    await expect(controller.sources(P, '2026-12-23', '2026-12-01', undefined, undefined, req)).rejects.toThrow(BadRequestException)
    await expect(controller.campaigns(P, undefined as never, '2026-12-01', undefined, req)).rejects.toThrow(BadRequestException)
    await expect(controller.workspaceTotals('2024-01-01', '2026-12-01', 'UTC', undefined, undefined, req)).rejects.toThrow(/366/)
  })
})
