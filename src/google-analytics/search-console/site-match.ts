import type { SearchConsoleSite } from './search-console.client'

function hostOf(websiteUrl: string): string | null {
  const trimmed = websiteUrl.trim()
  if (!trimmed) return null
  try {
    return new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`).hostname.toLowerCase()
  } catch {
    return null
  }
}

/**
 * The Search Console property that covers a project's website:
 *   1. a domain property for the site's domain (or a parent domain),
 *   2. else a URL-prefix property on the same host (with or without www),
 *   3. with no website on the project, the only verified property if
 *      there is exactly one.
 * Unverified properties never count.
 */
export function pickSite(
  sites: SearchConsoleSite[],
  websiteUrl: string | null | undefined,
): SearchConsoleSite | null {
  const verified = sites.filter(s => s.permissionLevel !== 'siteUnverifiedUser')
  const host = websiteUrl ? hostOf(websiteUrl) : null
  if (!host) return verified.length === 1 ? verified[0] : null

  const bare = host.replace(/^www\./, '')
  const domainMatch = verified.find(s => {
    if (!s.siteUrl.startsWith('sc-domain:')) return false
    const domain = s.siteUrl.slice('sc-domain:'.length).toLowerCase()
    return bare === domain || bare.endsWith(`.${domain}`)
  })
  if (domainMatch) return domainMatch

  return (
    verified.find(s => {
      if (s.siteUrl.startsWith('sc-domain:')) return false
      const siteHost = hostOf(s.siteUrl)
      return siteHost != null && siteHost.replace(/^www\./, '') === bare
    }) ?? null
  )
}

export { hostOf }
