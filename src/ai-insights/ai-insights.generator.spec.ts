// The AI and the heavy services are mocked: no network, no DB.
const generateContent = jest.fn()
jest.mock('@google/genai', () => ({
  GoogleGenAI: jest.fn().mockImplementation(() => ({ models: { generateContent } })),
}))
jest.mock('../project-overview/project-overview.service', () => ({
  ProjectOverviewService: class {},
}))
jest.mock('../projects/projects.repository', () => ({ ProjectsRepository: class {} }))
jest.mock('../user-settings/user-settings.service', () => ({ UserSettingsService: class {} }))
jest.mock('../project-overview/insights/fetch-insights', () => ({
  projectLabel: (name: string) => name,
}))

import { AiInsightsGenerator } from './ai-insights.generator'

const chart = (n: number, total: number | null) => ({
  buckets: Array.from({ length: n }, () => ({ total, secondary: null })),
  primaryUnavailable: total === null,
  secondaryUnavailable: true,
})

/** A project's numbers: `visitors` a day on every day. */
function overview(perProject: Record<string, number | null>) {
  const value = (p: string) => perProject[p] ?? null
  return {
    fetchPeriodChart: jest.fn(async (_u, p: string, _r, mode: string) =>
      chart(mode === 'day' ? 31 : 13, value(p)),
    ),
    fetchHourChart: jest.fn(async (_u, p: string) => chart(24, value(p))),
    fetchSources: jest.fn(async () => ({ sources: [] })),
    fetchSubscriptions: jest.fn(async () => ({ connected: false })),
  }
}

const answer = (insights: unknown[]) => ({
  text: JSON.stringify({ stable: insights.length === 0, insights }),
})
const insight = (title: string, importance: number) => ({
  title,
  detail: 'd',
  metric: 'visitors',
  direction: 'up',
  tone: 'good',
  importance,
})

function make(projects: { id: string; name: string }[], numbers: Record<string, number | null>) {
  const projectsRepo = { findByUserId: jest.fn(async () => ({ data: projects, error: null })) }
  const o = overview(numbers)
  const settings = { get: jest.fn(async () => ({ timezone: 'UTC' })) }
  return {
    gen: new AiInsightsGenerator(o as never, projectsRepo as never, settings as never),
    o,
    projectsRepo,
  }
}

const key = process.env.GEMINI_API_KEY
beforeAll(() => (process.env.GEMINI_API_KEY = 'test-key'))
afterAll(() => (process.env.GEMINI_API_KEY = key))
beforeEach(() => generateContent.mockReset())

describe('AiInsightsGenerator.generate', () => {
  it('reads only the asking user’s projects', async () => {
    generateContent.mockResolvedValue(answer([]))
    const { gen, o, projectsRepo } = make([{ id: 'p1', name: 'a' }], { p1: 400 })
    await gen.generate('user-1')
    expect(projectsRepo.findByUserId).toHaveBeenCalledWith('user-1')
    expect(o.fetchPeriodChart.mock.calls.every(c => c[0] === 'user-1' && c[1] === 'p1')).toBe(true)
  })

  it('says "no projects" and "no data" instead of "all stable"', async () => {
    expect(await make([], {}).gen.generate('u')).toMatchObject({
      stable: false,
      reason: 'no_projects',
      items: [],
    })
    // Just connected: all zeros. Not connected: all null.
    const r = await make(
      [
        { id: 'p1', name: 'a' },
        { id: 'p2', name: 'b' },
      ],
      { p1: 0, p2: null },
    ).gen.generate('u')
    expect(r).toMatchObject({ stable: false, reason: 'no_data', items: [] })
    expect(generateContent).not.toHaveBeenCalled()
  })

  it('is stable when the AI finds nothing worth saying', async () => {
    generateContent.mockResolvedValue(answer([]))
    expect(await make([{ id: 'p1', name: 'a' }], { p1: 400 }).gen.generate('u')).toMatchObject({
      stable: true,
      reason: null,
    })
  })

  it('keeps the other projects’ insights when one project’s AI call fails, best first, at most 5', async () => {
    generateContent
      .mockRejectedValueOnce(Object.assign(new Error('bad request'), { status: 400 }))
      .mockResolvedValueOnce(answer([insight('b1', 1), insight('b2', 3), insight('b3', 2)]))
      .mockResolvedValueOnce(answer([insight('c1', 2), insight('c2', 1), insight('c3', 3)]))
    const projects = [
      { id: 'p1', name: 'a' },
      { id: 'p2', name: 'b' },
      { id: 'p3', name: 'c' },
    ]
    const r = await make(projects, { p1: 100, p2: 200, p3: 300 }).gen.generate('u')
    expect(r.items.map(i => i.title)).toEqual(['b2', 'c3', 'b3', 'c1', 'b1'])
    expect(r.items.find(i => i.title === 'c3')).toMatchObject({ projectId: 'p3', project: 'c' })
  })

  it('fails the run only when every project failed', async () => {
    generateContent.mockRejectedValue(Object.assign(new Error('bad key'), { status: 403 }))
    await expect(make([{ id: 'p1', name: 'a' }], { p1: 400 }).gen.generate('u')).rejects.toThrow(
      'bad key',
    )
  })

  it('reads projects that share one connection (same numbers) only once', async () => {
    generateContent.mockResolvedValue(answer([]))
    const { gen } = make(
      [
        { id: 'p1', name: 'a' },
        { id: 'p2', name: 'b' },
      ],
      { p1: 400, p2: 400 },
    )
    const r = await gen.generate('u')
    expect(r.prompts).toHaveLength(1)
  })

  it('asks about at most 8 projects for a user with hundreds', async () => {
    generateContent.mockResolvedValue(answer([]))
    const projects = Array.from({ length: 300 }, (_, i) => ({ id: `p${i}`, name: `n${i}` }))
    const numbers = Object.fromEntries(projects.map((p, i) => [p.id, 100 + i]))
    const r = await make(projects, numbers).gen.generate('u')
    expect(r.prompts).toHaveLength(8)
    // Bounded prompt: tables and lists, not raw events.
    expect(Math.max(...r.prompts.map(p => p.prompt.length))).toBeLessThan(12_000)
  })

  it('waits and tries again when the AI is busy', async () => {
    jest.useFakeTimers()
    generateContent
      .mockRejectedValueOnce(Object.assign(new Error('overloaded'), { status: 503 }))
      .mockResolvedValueOnce(answer([insight('x', 2)]))
    const run = make([{ id: 'p1', name: 'a' }], { p1: 400 }).gen.generate('u')
    await jest.advanceTimersByTimeAsync(6_000)
    const r = await run
    jest.useRealTimers()
    expect(r.items.map(i => i.title)).toEqual(['x'])
    expect(generateContent).toHaveBeenCalledTimes(2)
  })
})
