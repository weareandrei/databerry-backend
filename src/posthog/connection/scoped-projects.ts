import { Logger } from '@nestjs/common'
import { POSTHOG_CLOUD_HOSTS, safeFetch } from '../../common/safe-outbound-url'

const logger = new Logger('PosthogScopedProjects')

export interface PosthogProjectOption {
  id: string
  name: string
  organization: string | null
}

/**
 * Projects a *project-scoped* personal API key can read.
 *
 * PostHog lets a personal key be limited to specific projects. Such a key
 * is refused by the org-wide `GET /api/projects/` list ("API keys with
 * scoped projects are only supported on project-based endpoints"), but it
 * can always describe itself (`/api/personal_api_keys/@current/`) and read
 * each project it's scoped to (`/api/projects/{id}/`). So: ask the key
 * which projects it's limited to, then load those one by one.
 *
 * Returns `null` when the key isn't project-scoped or PostHog won't say —
 * the caller then shows its usual "key rejected" message.
 */
export async function listScopedPosthogProjects(
  host: string,
  apiKey: string,
): Promise<PosthogProjectOption[] | null> {
  const base = host.replace(/\/$/, '')
  const get = (path: string) =>
    safeFetch(
      `${base}${path}`,
      { headers: { Authorization: `Bearer ${apiKey}` } },
      { trustedHosts: POSTHOG_CLOUD_HOSTS },
    )

  const keyRes = await get('/api/personal_api_keys/@current/')
  if (!keyRes.ok) {
    logger.warn(`@current ${keyRes.status}`)
    return null
  }
  const key = (await keyRes.json().catch(() => ({}))) as { scoped_teams?: unknown }
  const ids = Array.isArray(key.scoped_teams)
    ? key.scoped_teams.filter((id): id is number | string =>
        typeof id === 'number' || (typeof id === 'string' && id !== ''),
      )
    : []
  if (ids.length === 0) return null

  const projects = await Promise.all(
    ids.slice(0, 50).map(async id => {
      const res = await get(`/api/projects/${encodeURIComponent(String(id))}/`)
      if (!res.ok) {
        logger.warn(`project ${id}: ${res.status}`)
        return null
      }
      const p = (await res.json().catch(() => ({}))) as {
        id?: number | string
        name?: string
        organization?: string
      }
      return {
        id: String(p.id ?? id),
        name: p.name ?? `Project ${id}`,
        organization: p.organization ?? null,
      }
    }),
  )
  const readable = projects.filter((p): p is PosthogProjectOption => p != null)
  return readable.length > 0 ? readable : null
}
