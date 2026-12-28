import { z } from 'zod'

/**
 * Startup check of the environment. Runs before Nest boots (see main.ts):
 *
 *   - CORE variables the server can't work without → missing or malformed
 *     stops the boot with one message listing every problem, instead of a
 *     500 on the first request that needs them.
 *   - FEATURE variables → a missing group is a warning naming the feature
 *     that's off (e.g. "Calendly connections"), and the server still boots.
 *
 * Code keeps reading `process.env` directly; this only guarantees what's
 * there is usable.
 */

const url = z.url({ protocol: /^https?$/ })
const postgresUrl = z.string().regex(/^postgres(ql)?:\/\//, 'must be a postgres:// URL')

const core = z.object({
  SUPABASE_URL: url,
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(20, 'must be the service_role key'),
  ENCRYPTION_KEY: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/, 'must be 64 hex characters (openssl rand -hex 32)'),
  PORT: z.coerce.number().int().min(1).max(65535).optional(),
  NODE_ENV: z.enum(['development', 'production', 'test']).optional(),
  DATABASE_URL: postgresUrl.optional(),
  JOBS_DATABASE_URL: postgresUrl.optional(),
  FRONTEND_URL: z
    .string()
    .optional()
    .refine(
      v => !v || v.split(',').every(s => url.safeParse(s.trim()).success),
      'must be a URL or a comma-separated list of URLs',
    ),
  WEBHOOK_BASE_URL: url.optional(),
  SENTRY_DSN: url.optional(),
  POLAR_SERVER: z.enum(['sandbox', 'production']).optional(),
})

/** Feature → the variables it needs together. */
const FEATURES: Record<string, string[]> = {
  'Direct Postgres (activity timeline, durable job queue)': ['DATABASE_URL'],
  'Browser access from the web app (CORS) and OAuth redirects': ['FRONTEND_URL'],
  'Databerry billing (Polar subscriptions)': ['POLAR_ACCESS_TOKEN', 'POLAR_WEBHOOK_SECRET'],
  'Google Analytics + Search Console connections': ['GA_CLIENT_ID', 'GA_CLIENT_SECRET'],
  'Calendly connections': ['CALENDLY_CLIENT_ID', 'CALENDLY_CLIENT_SECRET'],
  'Sentry connections': ['SENTRY_CLIENT_ID', 'SENTRY_CLIENT_SECRET', 'SENTRY_INTEGRATION_SLUG'],
  'Webhook URLs for integrations': ['WEBHOOK_BASE_URL'],
  'AI chat': ['GEMINI_API_KEY'],
  'Emails (contact form, feedback, suggestions)': ['RESEND_API_KEY', 'RESEND_FROM'],
  'Error tracking': ['SENTRY_DSN'],
}

export interface EnvReport {
  /** Problems that must stop the boot. */
  errors: string[]
  /** Features that are off, with the variables they're missing. */
  warnings: string[]
}

export function checkEnv(env: NodeJS.ProcessEnv = process.env): EnvReport {
  // Treat empty strings (common in .env files) as unset.
  const present = Object.fromEntries(
    Object.entries(env).filter(([, v]) => typeof v === 'string' && v.trim() !== ''),
  )
  // POLAR_API_KEY is another name for POLAR_ACCESS_TOKEN.
  if (present.POLAR_ACCESS_TOKEN === undefined && present.POLAR_API_KEY !== undefined) {
    present.POLAR_ACCESS_TOKEN = present.POLAR_API_KEY
  }

  const errors: string[] = []
  const parsed = core.safeParse(present)
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const name = issue.path.join('.')
      errors.push(present[name] === undefined ? `${name} is not set` : `${name} ${issue.message}`)
    }
  }

  const warnings: string[] = []
  for (const [feature, vars] of Object.entries(FEATURES)) {
    const missing = vars.filter(v => present[v] === undefined)
    if (missing.length > 0) warnings.push(`${feature} — off, missing ${missing.join(', ')}`)
  }
  return { errors, warnings }
}
