import { SingleFlight } from './single-flight'

/**
 * Keeps results in memory for a short while, for reads that cost a lot and may
 * be a few minutes old. Callers asking for the same key at once share one run;
 * a failure isn't kept. Per server instance.
 */
export class ShortCache<T> {
  private readonly entries = new Map<string, { value: T; expiresAt: number }>()
  private readonly running = new SingleFlight<T>()

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries = 500,
  ) {}

  async get(key: string, load: () => Promise<T>): Promise<T> {
    const hit = this.entries.get(key)
    if (hit && hit.expiresAt > Date.now()) return hit.value
    return this.running.run(key, async () => {
      const value = await load()
      this.entries.delete(key)
      // Oldest first: a Map keeps the order things were added in.
      const oldest = this.entries.keys().next()
      if (this.entries.size >= this.maxEntries && !oldest.done) this.entries.delete(oldest.value)
      this.entries.set(key, { value, expiresAt: Date.now() + this.ttlMs })
      return value
    })
  }

  /** Forget `key`, so the next `get` loads it again. */
  delete(key: string): void {
    this.entries.delete(key)
  }
}
