/**
 * Error tracking (Sentry). Imported FIRST in main.ts — before Nest or
 * any HTTP library loads — so Sentry can instrument them.
 *
 * Off unless SENTRY_DSN is set. Not to be confused with `src/sentry/`,
 * which is Databerry's Sentry *integration* (users connecting their own
 * Sentry orgs).
 */
import 'dotenv/config'
import * as Sentry from '@sentry/nestjs'

if (process.env.SENTRY_DSN) {
  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    environment: process.env.SENTRY_ENVIRONMENT ?? process.env.NODE_ENV ?? 'development',
    release: process.env.SENTRY_RELEASE,
    // Errors only by default; tracing costs quota. Raise to sample requests.
    tracesSampleRate: Number(process.env.SENTRY_TRACES_SAMPLE_RATE ?? 0),
    beforeSend(event) {
      // Never ship credentials, even if a library put them on the event.
      const headers = event.request?.headers
      if (headers) {
        for (const h of ['authorization', 'cookie', 'stripe-signature', 'x-api-key', 'x-vercel-token']) {
          if (h in headers) headers[h] = '[redacted]'
        }
      }
      if (event.request?.data) event.request.data = '[redacted]'
      // Query strings carry OAuth codes / state and the legacy `?token=`.
      if (event.request) {
        delete event.request.query_string
        if (event.request.url) event.request.url = event.request.url.split('?')[0]
      }
      return event
    },
  })
}
