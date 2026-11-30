/**
 * Per-key "only one in flight" for async work: while a call for `key` is
 * running, later callers get the same promise instead of starting their
 * own. Used for OAuth token refreshes — Calendly and Sentry rotate the
 * refresh token on every refresh, so two concurrent refreshes would have
 * the second one present an already-consumed token and fail as if the
 * user had revoked access.
 *
 * In-process only; cross-instance races are handled by the callers
 * (re-read the stored token and retry once on a rejected grant).
 */
export class SingleFlight<T> {
  private readonly inflight = new Map<string, Promise<T>>()

  run(key: string, work: () => Promise<T>): Promise<T> {
    const existing = this.inflight.get(key)
    if (existing) return existing
    const promise = Promise.resolve()
      .then(work)
      .finally(() => {
        if (this.inflight.get(key) === promise) this.inflight.delete(key)
      })
    this.inflight.set(key, promise)
    return promise
  }

  /** Number of keys currently in flight (for tests / diagnostics). */
  get size(): number {
    return this.inflight.size
  }
}

/**
 * True for a token-endpoint status that means "this grant was rejected"
 * (`invalid_grant` and friends) rather than an outage — the case where
 * another process may simply have rotated the refresh token first.
 */
export function isRejectedGrantStatus(status: number): boolean {
  return status === 400 || status === 401
}
