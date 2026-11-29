/**
 * `connection_sync_state.cursor` for PostHog: `{ v: 1, projectId, next }`
 * where `next` is the path + query of PostHog's `next` URL (the host is
 * re-applied from the connection's credentials by `getPersonsPage`, so a
 * stored value can never redirect the API key elsewhere).
 */
export function serializePersonsCursor(nextUrl: string, projectId: string): string {
  const u = new URL(nextUrl, 'http://placeholder.invalid')
  return JSON.stringify({ v: 1, projectId, next: `${u.pathname}${u.search}` })
}

export function parsePersonsCursor(raw: string | null | undefined, projectId: string): string | null {
  if (!raw) return null
  try {
    const c = JSON.parse(raw) as { v?: number; projectId?: string; next?: unknown }
    if (c?.v !== 1 || c.projectId !== projectId) return null
    return typeof c.next === 'string' && c.next.startsWith('/api/') ? c.next : null
  } catch {
    return null
  }
}
