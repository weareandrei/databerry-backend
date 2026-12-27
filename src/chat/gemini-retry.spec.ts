import { isTransientGeminiError, retryPlan, withGeminiRetry } from './gemini-retry'

const busy = () =>
  Object.assign(new Error('This model is currently experiencing high demand. Please try again later.'), {
    status: 503,
  })
const noSleep = async () => {}

describe('withGeminiRetry', () => {
  const plan = retryPlan('main', 'lite')

  it('answers from the main model when it works', async () => {
    const call = jest.fn(async (model: string) => `ok:${model}`)
    await expect(withGeminiRetry(plan, call, { sleep: noSleep })).resolves.toBe('ok:main')
    expect(call).toHaveBeenCalledTimes(1)
  })

  it('tries again after a busy answer', async () => {
    const call = jest.fn().mockRejectedValueOnce(busy()).mockResolvedValueOnce('ok')
    await expect(withGeminiRetry(plan, call, { sleep: noSleep })).resolves.toBe('ok')
    expect(call.mock.calls.map(c => c[0])).toEqual(['main', 'main'])
  })

  it('moves to the fallback when the main model stays busy', async () => {
    const call = jest.fn(async (model: string) => {
      if (model === 'main') throw busy()
      return 'ok:lite'
    })
    await expect(withGeminiRetry(plan, call, { sleep: noSleep })).resolves.toBe('ok:lite')
    expect(call.mock.calls.map(c => c[0])).toEqual(['main', 'main', 'main', 'lite'])
  })

  it('throws the busy error when every try fails', async () => {
    const call = jest.fn(async () => {
      throw busy()
    })
    await expect(withGeminiRetry(plan, call, { sleep: noSleep })).rejects.toThrow(/high demand/)
    expect(call).toHaveBeenCalledTimes(4)
  })

  it('never retries an error that would fail again', async () => {
    const call = jest.fn(async () => {
      throw Object.assign(new Error('API key not valid'), { status: 400 })
    })
    await expect(withGeminiRetry(plan, call, { sleep: noSleep })).rejects.toThrow(/API key/)
    expect(call).toHaveBeenCalledTimes(1)
  })

  it('waits a little longer each time', async () => {
    const waits: number[] = []
    const call = jest.fn(async () => {
      throw busy()
    })
    await withGeminiRetry(plan, call, { sleep: async ms => void waits.push(ms) }).catch(() => {})
    expect(waits).toEqual([800, 2000])
  })
})

describe('isTransientGeminiError', () => {
  it('knows busy and rate-limit errors, also inside the JSON envelope', () => {
    expect(isTransientGeminiError(busy())).toBe(true)
    expect(isTransientGeminiError(new Error('got status: 429. {"error":{"code":429,"status":"RESOURCE_EXHAUSTED"}}'))).toBe(true)
    expect(isTransientGeminiError(new Error('Invalid argument'))).toBe(false)
  })
})
