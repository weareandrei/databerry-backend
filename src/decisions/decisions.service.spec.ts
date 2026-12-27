const generateContent = jest.fn()
jest.mock('@google/genai', () => ({
  GoogleGenAI: jest.fn().mockImplementation(() => ({ models: { generateContent } })),
}))
jest.mock('../common/ownership.service', () => ({ OwnershipService: class {} }))
jest.mock('../project-overview/project-overview.service', () => ({
  ProjectOverviewService: class {},
}))
jest.mock('../project-settings/project-settings.service', () => ({
  ProjectSettingsService: class {},
}))

import { DecisionsService } from './decisions.service'

const ok = <T>(data: T) => Promise.resolve({ data, error: null })
const row = (id: string, happened_on: string, title = id) => ({
  id,
  project_id: 'p1',
  happened_on,
  title,
  note: null,
  analysis: null,
  created_at: 'x',
  updated_at: 'x',
})

function make(decision = row('d1', '2026-11-20')) {
  const repo = {
    findById: jest.fn(() => ok(decision)),
    listByProject: jest.fn(() =>
      ok([decision, row('d2', '2026-11-25', 'Raised prices'), row('d3', '2025-01-01', 'Long ago')]),
    ),
    update: jest.fn((_u, _id, patch: Record<string, unknown>) => ok({ ...decision, ...patch })),
  }
  const ownership = { assertProject: jest.fn(async () => undefined) }
  const chart = (total: number) => ({
    totalPrimary: total,
    totalSecondary: 50,
    primaryUnavailable: false,
    secondaryUnavailable: false,
  })
  const overview = {
    fetchChart: jest.fn(async (_u, _p, from: string) => chart(from < '2026-11-20' ? 100 : 150)),
    fetchSources: jest.fn(async () => ({ sources: [] })),
  }
  const settings = { get: jest.fn(async () => ({ conversionEvent: null })) }
  const svc = new DecisionsService(
    repo as never,
    ownership as never,
    overview as never,
    settings as never,
  )
  return { svc, repo, overview }
}

const key = process.env.GEMINI_API_KEY
beforeAll(() => (process.env.GEMINI_API_KEY = 'test-key'))
afterAll(() => (process.env.GEMINI_API_KEY = key))
beforeEach(() => {
  generateContent.mockReset()
  jest.useFakeTimers({
    now: new Date('2026-12-09T12:00:00Z'),
    doNotFake: ['setImmediate', 'nextTick'],
  })
})
afterEach(() => jest.useRealTimers())

describe('DecisionsService.analyze', () => {
  it('compares before and after for the user, keeps the numbers even when the AI fails', async () => {
    generateContent.mockRejectedValueOnce(new Error('503'))
    const { svc, repo, overview } = make()
    const d = await svc.analyze('user-1', 'd1', 'UTC')
    expect(repo.findById).toHaveBeenCalledWith('user-1', 'd1')
    expect(overview.fetchChart.mock.calls.every(c => c[0] === 'user-1' && c[1] === 'p1')).toBe(true)
    expect(d.analysis).toMatchObject({ status: 'ready', days: 19, summary: null })
    expect(d.analysis!.changes).toContainEqual({
      metric: 'visitors',
      before: 100,
      after: 150,
      changePct: 50,
    })
    // Only decisions inside the compared period, never itself.
    expect(d.analysis!.overlapping).toEqual([{ title: 'Raised prices', happenedOn: '2026-11-25' }])
    expect(repo.update).toHaveBeenCalled()
  })

  it('is "too early" (and stores nothing) in the first days', async () => {
    const { svc, repo, overview } = make(row('d1', '2026-12-08'))
    const d = await svc.analyze('user-1', 'd1', 'UTC')
    expect(d.analysis).toMatchObject({ status: 'too_early', days: 1 })
    expect(repo.update).not.toHaveBeenCalled()
    expect(overview.fetchChart).not.toHaveBeenCalled()
  })

  it('404s another user’s decision', async () => {
    const { svc, repo } = make()
    repo.findById.mockReturnValueOnce(ok(null as never))
    await expect(svc.analyze('intruder', 'd1')).rejects.toThrow('Decision not found')
  })
})
