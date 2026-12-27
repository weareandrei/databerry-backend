/**
 * Gemini sometimes answers "This model is currently experiencing high demand"
 * (503) or runs out of a per-minute limit (429), even on a paid key: busy
 * capacity is Google's, not ours. Such a moment passes, so one failed call
 * shouldn't fail the whole question: try again shortly, then on a lighter
 * model, before giving up.
 */

/** True when trying again later could work: busy, rate-limited, or briefly down. */
export function isTransientGeminiError(err: unknown): boolean {
  const status = (err as { status?: unknown } | null)?.status
  if (status === 429 || status === 500 || status === 503 || status === 504) return true
  const text = err instanceof Error ? err.message : String(err)
  return /high demand|overloaded|UNAVAILABLE|RESOURCE_EXHAUSTED|try again later|"code":\s*(429|500|503|504)/i.test(text)
}

export interface RetryPlan {
  /** Tried in order; the same model may repeat. */
  models: readonly string[]
  /** Wait before each try after the first, in ms (one fewer than `models`). */
  waitsMs: readonly number[]
}

/** The main model three times, a little apart, then the fallback once. */
export function retryPlan(model: string, fallback: string): RetryPlan {
  return { models: [model, model, model, fallback], waitsMs: [800, 2000, 0] }
}

/**
 * Runs `call` with each model of the plan until one works. Only errors that
 * may pass are tried again; any other is thrown at once. The last error is
 * thrown when every try failed.
 */
export async function withGeminiRetry<T>(
  plan: RetryPlan,
  call: (model: string) => Promise<T>,
  {
    onRetry,
    sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  }: {
    onRetry?: (info: { attempt: number; nextModel: string; error: unknown }) => void
    sleep?: (ms: number) => Promise<void>
  } = {},
): Promise<T> {
  let lastError: unknown
  for (let i = 0; i < plan.models.length; i++) {
    const model = plan.models[i]!
    if (i > 0) {
      onRetry?.({ attempt: i + 1, nextModel: model, error: lastError })
      const wait = plan.waitsMs[i - 1] ?? 0
      if (wait > 0) await sleep(wait)
    }
    try {
      return await call(model)
    } catch (err) {
      if (!isTransientGeminiError(err)) throw err
      lastError = err
    }
  }
  throw lastError
}
