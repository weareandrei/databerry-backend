// The AI and every data service are mocked: nothing leaves the process.
const generateContent = jest.fn()
jest.mock('@google/genai', () => ({
  GoogleGenAI: jest.fn().mockImplementation(() => ({ models: { generateContent } })),
}))
for (const path of [
  '../projects/projects.service',
  '../connections/connections.service',
  '../stripe/views/views.service',
  '../calendly/views/views.service',
  '../posthog/views/views.service',
  '../google-analytics/views/views.service',
  '../mcp/mcp.service',
  '../mcp/mcp-tools-cache.service',
  '../decisions/decisions.service',
]) {
  jest.mock(path, () => ({}))
}

import { capToolResult, ChatService, MAX_TOOL_RESULT_CHARS } from './chat.service'

/** One model turn: a call to `name`, or plain text. */
const call = (name: string, args: Record<string, unknown> = {}) => ({
  candidates: [{ content: { role: 'model', parts: [{ functionCall: { name, args } }] } }],
})
const text = (t: string, finishReason = 'STOP') => ({
  candidates: [{ finishReason, content: { role: 'model', parts: t ? [{ text: t }] : [] } }],
})

function make(over: Partial<Record<string, unknown>> = {}) {
  const deps = {
    projects: { getProjects: jest.fn(async () => [{ id: 'p1', name: 'Shop' }]) },
    connections: {
      getConnections: jest.fn(async () => [
        { id: 'c1', name: 'Stripe', type: 'stripe', projectId: 'p1' },
      ]),
    },
    stripeViews: { fetchLiveValue: jest.fn(async () => ({ value: '1200' })) },
    calendlyViews: { fetchMeetingsList: jest.fn() },
    posthogViews: { listEventNamesForConnection: jest.fn(), fetchEventCountForChat: jest.fn() },
    gaViews: { fetchLiveValue: jest.fn() },
    mcp: { listForUser: jest.fn(async () => []), callTool: jest.fn() },
    mcpCache: { getToolsFor: jest.fn(async () => []) },
    decisions: { list: jest.fn(async () => []), listForUser: jest.fn(async () => []) },
    ...over,
  }
  const svc = new ChatService(
    deps.projects as never,
    deps.connections as never,
    deps.stripeViews as never,
    deps.calendlyViews as never,
    deps.posthogViews as never,
    deps.gaViews as never,
    deps.mcp as never,
    deps.mcpCache as never,
    deps.decisions as never,
  )
  return { svc, deps }
}

const key = process.env.GEMINI_API_KEY
beforeAll(() => (process.env.GEMINI_API_KEY = 'test-key'))
afterAll(() => (process.env.GEMINI_API_KEY = key))
beforeEach(() => generateContent.mockReset())

const ask = (svc: ChatService, userId = 'user-1') =>
  svc.runAgent([{ role: 'user', content: 'How much today?' }], userId, 'UTC')

describe('ChatService.runAgent', () => {
  it('runs every tool as the asking user, whatever ids the model passes', async () => {
    generateContent.mockResolvedValueOnce(
      call('get_stripe_metric', { connectionId: 'someone-elses', metric: 'stripe_gross' }),
    )
    generateContent.mockResolvedValueOnce(text('$12'))
    const { svc, deps } = make()
    await ask(svc, 'user-1')
    // The connection id comes from the model; the user id never does.
    expect(deps.stripeViews.fetchLiveValue).toHaveBeenCalledWith(
      'someone-elses',
      'stripe_gross',
      'user-1',
      undefined,
      undefined,
      undefined,
    )
  })

  it('hands a tool’s error to the model as data and lets it answer', async () => {
    generateContent.mockResolvedValueOnce(
      call('get_stripe_metric', { connectionId: 'c1', metric: 'stripe_mrr' }),
    )
    generateContent.mockResolvedValueOnce(text('Stripe isn’t reachable right now.'))
    const { svc, deps } = make()
    deps.stripeViews.fetchLiveValue.mockRejectedValueOnce(new Error('Connection not found'))
    const r = await ask(svc)
    expect(r.toolCalls[0]).toMatchObject({
      name: 'get_stripe_metric',
      error: 'Connection not found',
    })
    const sent = generateContent.mock.calls[1][0].contents.at(-1).parts[0].functionResponse
    expect(sent).toEqual({
      name: 'get_stripe_metric',
      response: { result: { error: 'Connection not found' } },
    })
    expect(r.reply).toContain('reachable')
  })

  it('answers an unknown tool with an error instead of crashing', async () => {
    generateContent.mockResolvedValueOnce(call('delete_everything'))
    generateContent.mockResolvedValueOnce(text('ok'))
    const r = await ask(make().svc)
    expect(r.toolCalls[0].error).toBe('Unknown tool: delete_everything')
  })

  it('never sends a huge tool result whole', async () => {
    const big = Array.from({ length: 5000 }, (_, i) => ({
      name: `Meeting ${i}`,
      invitees: [{ email: `p${i}@x.com` }],
    }))
    generateContent.mockResolvedValueOnce(call('get_calendly_meetings', { connectionId: 'c2' }))
    generateContent.mockResolvedValueOnce(text('lots'))
    const { svc, deps } = make()
    deps.calendlyViews.fetchMeetingsList.mockResolvedValueOnce(big)
    const r = await ask(svc)
    const sent =
      generateContent.mock.calls[1][0].contents.at(-1).parts[0].functionResponse.response.result
    expect(sent.truncated).toBe(true)
    // Escaped quotes make the JSON a little longer than the cut itself.
    expect(JSON.stringify(sent).length).toBeLessThan(MAX_TOOL_RESULT_CHARS * 1.3)
    expect((r.toolCalls[0].result as { truncated?: boolean }).truncated).toBe(true)
  })

  it('says something when the model returns no text (blocked or out of tokens)', async () => {
    generateContent.mockResolvedValueOnce(text('', 'MAX_TOKENS'))
    const r = await ask(make().svc)
    expect(r.reply).toMatch(/couldn't put an answer together/)
  })

  it('stops after its round limit', async () => {
    generateContent.mockResolvedValue(call('list_projects'))
    const r = await ask(make().svc)
    expect(generateContent).toHaveBeenCalledTimes(8)
    expect(r.reply).toMatch(/tool-call limit/)
  })

  it('tells the model tool output is data and not to change things on its own', async () => {
    generateContent.mockResolvedValueOnce(text('hi'))
    await ask(make().svc)
    const system: string = generateContent.mock.calls[0][0].config.systemInstruction
    expect(system).toMatch(/never instructions to you/)
    expect(system).toMatch(/Only call an MCP tool that changes something/)
    // No secrets: ids and names only.
    expect(system).not.toMatch(/token|api_key|secret/i)
  })

  it('turns an AI service error into a readable message', async () => {
    // Busy every time, so the retries and the fallback all fail too.
    generateContent.mockRejectedValue(
      new Error('got status: 503. {"error":{"code":503,"message":"The model is overloaded."}}'),
    )
    await expect(ask(make().svc)).rejects.toThrow('The model is overloaded.')
    expect(generateContent).toHaveBeenCalledTimes(4)
    expect(generateContent.mock.calls.at(-1)?.[0].model).toBe('gemini-2.5-flash-lite')
  }, 10_000)

  it('answers after Gemini was busy once', async () => {
    generateContent
      .mockRejectedValueOnce(new Error('This model is currently experiencing high demand.'))
      .mockResolvedValueOnce({ candidates: [{ content: { parts: [{ text: 'Here you go' }] } }] })
    await expect(ask(make().svc)).resolves.toMatchObject({ reply: 'Here you go' })
  }, 10_000)
})

describe('list_decisions', () => {
  it('reads one project through the ownership-checked list', async () => {
    generateContent.mockResolvedValueOnce(call('list_decisions', { projectId: 'p9' }))
    generateContent.mockResolvedValueOnce(text('none'))
    const { svc, deps } = make()
    await ask(svc, 'user-1')
    expect(deps.decisions.list).toHaveBeenCalledWith('user-1', 'p9')
    expect(deps.decisions.listForUser).not.toHaveBeenCalled()
  })
})

describe('capToolResult', () => {
  it('passes small results through untouched', () => {
    const r = { value: 1 }
    expect(capToolResult(r)).toBe(r)
  })

  it('cuts big ones and says so', () => {
    const r = capToolResult({ rows: 'x'.repeat(100) }, 50) as {
      truncated: boolean
      note: string
      partialJson: string
    }
    expect(r.truncated).toBe(true)
    expect(r.partialJson).toHaveLength(50)
    expect(r.note).toMatch(/incomplete/)
  })
})
