/**
 * Every background job queue, with its retry and concurrency policy.
 *
 * All queues use the `stately` policy keyed by `singletonKey`: per key at
 * most one job runs and one waits. Asking for the same work again while it
 * is queued is a no-op, and asking while it runs queues exactly one
 * follow-up — so a Stripe account or a project is never synced twice at
 * once, on any number of instances.
 *
 * `heartbeatSeconds`: the worker touches the job while it runs; if the
 * process dies (deploy, crash) the job is retried about a minute later
 * instead of staying "running" forever.
 */
export interface QueueSpec {
  name: string
  /** Attempts after the first before the job is marked failed. */
  retryLimit: number
  /** First retry delay in seconds; doubles each attempt (with jitter). */
  retryDelay: number
  /** Upper bound on the backoff delay, in seconds. */
  retryDelayMax: number
  /** Hard cap on one attempt's run time, in seconds. */
  expireInSeconds: number
  heartbeatSeconds: number
  /** How long finished jobs are kept (for status lookups), in seconds. */
  deleteAfterSeconds: number
  /** Jobs of this queue run at once, per instance. */
  concurrency: number
}

export const QUEUES = {
  /**
   * First-time 90-day Stripe backfill, or the gap-fill after a reconnect.
   * Data: `{ accountId }`, key: the Stripe account id.
   */
  stripeAccountSync: {
    name: 'stripe-account-sync',
    retryLimit: 6,
    retryDelay: 60,
    retryDelayMax: 3600,
    expireInSeconds: 2 * 3600,
    heartbeatSeconds: 60,
    deleteAfterSeconds: 24 * 3600,
    concurrency: 2,
  },
  /**
   * Nightly re-sync of the last week for one Stripe account (catches
   * webhooks that never arrived). Data: `{ accountId }`, key: account id.
   */
  stripeReconcile: {
    name: 'stripe-reconcile',
    retryLimit: 3,
    retryDelay: 300,
    retryDelayMax: 3600,
    expireInSeconds: 3600,
    heartbeatSeconds: 60,
    deleteAfterSeconds: 24 * 3600,
    concurrency: 2,
  },
  /**
   * Pull people from every identity source of one project.
   * Data: `{ userId, projectId }`, key: the project id. Finished jobs are
   * dropped after an hour: they're only read to answer "is it syncing?".
   */
  peopleSync: {
    name: 'people-sync',
    retryLimit: 3,
    retryDelay: 30,
    retryDelayMax: 900,
    expireInSeconds: 3600,
    heartbeatSeconds: 60,
    deleteAfterSeconds: 3600,
    concurrency: 3,
  },
} as const satisfies Record<string, QueueSpec>

export interface StripeAccountJob {
  accountId: string
}

export interface PeopleSyncJob {
  userId: string
  projectId: string
}
