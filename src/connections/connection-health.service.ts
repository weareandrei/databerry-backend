import { Injectable, Logger } from '@nestjs/common'
import { SupabaseService } from '../supabase/supabase.service'
import { isMissingSchemaError, warnOnce } from '../common/schema-compat'
import {
  classifyConnectionError,
  describeConnectionError,
  sanitizeErrorMessage,
  type ConnectionErrorKind,
  type ConnectionStatus,
} from './connection-health'

/** Re-stamp `last_ok_at` at most this often per connection while healthy. */
const OK_REFRESH_MS = 5 * 60_000
/** Same-kind errors with a new message are re-written at most this often. */
const ERROR_REWRITE_MS = 5 * 60_000
/** After a "column missing" error, retry the write this much later. */
const SCHEMA_RETRY_MS = 10 * 60_000
/** Stripe account → connection ids is cached this long. */
const ACCOUNT_CACHE_MS = 5 * 60_000

interface Known {
  status: ConnectionStatus
  message: string | null
  writtenAt: number
}

/**
 * Records the health of each connection on its `connections` row
 * (`status`, `last_error`, `last_ok_at`, `last_error_at` — added by
 * scripts/2026-12-connection-health.sql).
 *
 * Built to be called on every provider call without thinking about cost:
 *   - An in-process cache of the last state we wrote means a healthy
 *     connection costs one UPDATE per 5 minutes (to keep `last_ok_at`
 *     fresh), and a failing one costs one UPDATE when it starts failing
 *     (plus one per 5 min if the message changes).
 *   - Every method swallows its own errors: health bookkeeping must never
 *     break the request it's attached to.
 *   - If the columns don't exist yet (script not applied), writes are
 *     skipped, one warning is logged, and we try again 10 minutes later.
 *
 * The cache is per process, so with several instances each one writes
 * on its own transitions — harmless, the writes are idempotent.
 */
@Injectable()
export class ConnectionHealthService {
  private readonly logger = new Logger(ConnectionHealthService.name)
  private readonly known = new Map<string, Known>()
  private readonly accountConnections = new Map<string, { ids: string[]; at: number }>()
  private disabledUntil = 0

  constructor(private readonly supabaseService: SupabaseService) {}

  /** The provider answered successfully for this connection. */
  async markOk(connectionId: string | null | undefined): Promise<void> {
    if (!connectionId || this.disabled()) return
    const now = Date.now()
    const prev = this.known.get(connectionId)
    if (prev?.status === 'ok' && now - prev.writtenAt < OK_REFRESH_MS) return
    this.known.set(connectionId, { status: 'ok', message: null, writtenAt: now })
    // `last_error` / `last_error_at` are left as they were: they describe
    // the most recent failure, which is still useful history once healed.
    await this.write(connectionId, { status: 'ok', last_ok_at: new Date(now).toISOString() }, prev)
  }

  /** The provider call failed in a known way. `message` is sanitised again here. */
  async markError(
    connectionId: string | null | undefined,
    kind: ConnectionErrorKind,
    message: string,
  ): Promise<void> {
    if (!connectionId || this.disabled()) return
    const now = Date.now()
    const safe = sanitizeErrorMessage(message) || kind
    const prev = this.known.get(connectionId)
    if (prev?.status === kind && (prev.message === safe || now - prev.writtenAt < ERROR_REWRITE_MS)) {
      return
    }
    this.known.set(connectionId, { status: kind, message: safe, writtenAt: now })
    await this.write(
      connectionId,
      { status: kind, last_error: safe, last_error_at: new Date(now).toISOString() },
      prev,
    )
  }

  /**
   * Classify `err` (see `classifyConnectionError`), record it, and return
   * the kind so callers can surface it (e.g. the overview's
   * `providerStatus`).
   */
  async markFailure(connectionId: string | null | undefined, err: unknown): Promise<ConnectionErrorKind> {
    const kind = classifyConnectionError(err)
    await this.markError(connectionId, kind, describeConnectionError(err, kind))
    return kind
  }

  /**
   * Stripe syncs run per Stripe *account*; record the outcome on every
   * connection (manual key or Connect) that points at it.
   */
  async markStripeAccount(stripeAccountId: string, err?: unknown): Promise<void> {
    if (this.disabled()) return
    try {
      const ids = await this.connectionIdsForStripeAccount(stripeAccountId)
      await Promise.all(ids.map(id => (err === undefined ? this.markOk(id) : this.markFailure(id, err))))
    } catch (e) {
      this.logger.warn(`markStripeAccount(${stripeAccountId}) failed: ${String(e)}`)
    }
  }

  /** Drop the cached state for a connection (e.g. after a reconnect). */
  forget(connectionId: string): void {
    this.known.delete(connectionId)
  }

  private disabled(): boolean {
    return Date.now() < this.disabledUntil
  }

  private async write(
    connectionId: string,
    patch: Record<string, string>,
    prev: Known | undefined,
  ): Promise<void> {
    try {
      const { error } = await this.supabaseService
        .getClient()
        .from('connections')
        .update(patch)
        .eq('id', connectionId)
      if (!error) return
      this.restore(connectionId, prev)
      if (isMissingSchemaError(error)) {
        this.disabledUntil = Date.now() + SCHEMA_RETRY_MS
        warnOnce(
          this.logger,
          'connection_health_columns',
          'connections.status / last_error / last_ok_at are missing — connection health is not ' +
            'recorded. Apply scripts/2026-12-connection-health.sql.',
        )
        return
      }
      this.logger.warn(`health write failed for connection ${connectionId}: ${error.message}`)
    } catch (err) {
      this.restore(connectionId, prev)
      this.logger.warn(`health write threw for connection ${connectionId}: ${String(err)}`)
    }
  }

  /** A failed write must not leave the cache claiming it happened. */
  private restore(connectionId: string, prev: Known | undefined): void {
    if (prev) this.known.set(connectionId, prev)
    else this.known.delete(connectionId)
  }

  private async connectionIdsForStripeAccount(stripeAccountId: string): Promise<string[]> {
    const cached = this.accountConnections.get(stripeAccountId)
    if (cached && Date.now() - cached.at < ACCOUNT_CACHE_MS) return cached.ids
    const client = this.supabaseService.getClient()
    const [manual, connect] = await Promise.all([
      client.from('connections_stripe_manual').select('connection_id').eq('stripe_account_id', stripeAccountId),
      client.from('connections_stripe').select('connection_id').eq('stripe_account_id', stripeAccountId),
    ])
    const ids = [...(manual.data ?? []), ...(connect.data ?? [])].map(r => r.connection_id as string)
    this.accountConnections.set(stripeAccountId, { ids, at: Date.now() })
    return ids
  }
}
