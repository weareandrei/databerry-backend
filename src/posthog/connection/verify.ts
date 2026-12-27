import { BadGatewayException, BadRequestException, Logger } from '@nestjs/common'
import { isPosthogCloudHost, POSTHOG_CLOUD_HOSTS, safeFetch } from '../../common/safe-outbound-url'

const logger = new Logger('PosthogVerify')

/** The most common mix-up: the project key (`phc_…`) instead of a personal key (`phx_…`). */
export const PHC_KEY_MESSAGE =
  "That's a PostHog project API key (it starts with phc_). Databerry needs a " +
  'personal API key instead — it starts with phx_. Create one in PostHog under ' +
  'your avatar → Settings → Personal API keys.'

export function rejectedKeyMessage(detail: string): string {
  return (
    "PostHog didn't accept this API key. Two things to check: " +
    '(1) the key was copied correctly (no extra spaces), and ' +
    "(2) you picked the right region — if your PostHog account is on EU Cloud, switch the region toggle to EU." +
    detail
  )
}

/**
 * Check, before a PostHog connection is saved, that `apiKey` can read
 * project `projectId` on `host` (already SSRF-checked by the caller).
 * Throws a 400 with a message the UI can show as-is when the key or
 * project is wrong, and a 502 when PostHog can't be reached.
 */
export async function verifyPosthogProjectAccess(
  host: string,
  apiKey: string,
  projectId: string,
): Promise<void> {
  if (apiKey.startsWith('phc_')) throw new BadRequestException(PHC_KEY_MESSAGE)

  let res: Response
  try {
    res = await safeFetch(
      `${host.replace(/\/$/, '')}/api/projects/${encodeURIComponent(projectId)}/`,
      { headers: { Authorization: `Bearer ${apiKey}` } },
      { trustedHosts: POSTHOG_CLOUD_HOSTS },
    )
  } catch (err) {
    logger.warn(`PostHog verify: request failed: ${String(err)}`)
    throw new BadGatewayException("Couldn't reach PostHog. Check the region / host and try again.")
  }
  if (res.ok) {
    await checkKeyScopes(host, apiKey)
    return
  }

  const body = (await res.json().catch(() => ({}))) as { detail?: unknown }
  logger.warn(`PostHog verify ${res.status}: ${JSON.stringify(body).slice(0, 300)}`)
  if (res.status === 401 || res.status === 403) {
    // Echo PostHog's reason only from PostHog Cloud — a self-hosted host
    // is user-controlled.
    const detail =
      isPosthogCloudHost(host) && typeof body.detail === 'string'
        ? ` PostHog says: "${body.detail.slice(0, 300)}"`
        : ''
    throw new BadRequestException(rejectedKeyMessage(detail))
  }
  if (res.status === 404) {
    throw new BadRequestException(
      `PostHog project ${projectId} wasn't found for this API key. Pick the project again — ` +
        'and check the region (US vs. EU).',
    )
  }
  throw new BadGatewayException(
    "Couldn't reach PostHog. Give it a moment and try again — if it keeps failing, the " +
      'region might be wrong (US vs. EU).',
  )
}

/**
 * Read scopes every PostHog feature needs: Query (every chart and panel),
 * Person (the People sync), Event definition (the event pickers). Project
 * read is already proven by the project check above.
 */
export const REQUIRED_POSTHOG_SCOPES = ['query:read', 'person:read', 'event_definition:read'] as const

/** The required scopes a key's `scopes` list lacks (`*` means all). */
export function missingPosthogScopes(scopes: unknown): string[] {
  if (!Array.isArray(scopes)) return []
  if (scopes.includes('*')) return []
  // A write scope includes read.
  const has = (s: string) => scopes.includes(s) || scopes.includes(s.replace(/:read$/, ':write'))
  return REQUIRED_POSTHOG_SCOPES.filter(s => !has(s))
}

/**
 * Reject a key that can see the project but is missing a scope we need.
 * Without this the connection saves fine, then every chart fails with 403
 * and the connection shows "reconnect" with no hint why. Best-effort: if
 * PostHog won't describe the key (older self-hosted), the check is skipped.
 */
async function checkKeyScopes(host: string, apiKey: string): Promise<void> {
  let scopes: unknown
  try {
    const res = await safeFetch(
      `${host.replace(/\/$/, '')}/api/personal_api_keys/@current/`,
      { headers: { Authorization: `Bearer ${apiKey}` } },
      { trustedHosts: POSTHOG_CLOUD_HOSTS },
    )
    if (!res.ok) return
    scopes = ((await res.json().catch(() => ({}))) as { scopes?: unknown }).scopes
  } catch (err) {
    logger.warn(`PostHog verify: scope check skipped: ${String(err)}`)
    return
  }
  const missing = missingPosthogScopes(scopes)
  if (missing.length === 0) return
  throw new BadRequestException(
    `This PostHog API key is missing ${missing.length === 1 ? 'a permission' : 'permissions'} ` +
      `Databerry needs: ${missing.join(', ')}. In PostHog, edit the personal API key (or create a ` +
      'new one) and give it read access to Query, Person, Event definition and Project.',
  )
}
