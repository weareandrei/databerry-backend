import { pickSite } from './site-match'

const owner = (siteUrl: string) => ({ siteUrl, permissionLevel: 'siteOwner' })

describe('pickSite', () => {
  it('prefers the domain property', () => {
    const sites = [owner('https://www.foxpanel.app/'), owner('sc-domain:foxpanel.app')]
    expect(pickSite(sites, 'https://www.foxpanel.app')?.siteUrl).toBe('sc-domain:foxpanel.app')
  })

  it('matches a parent domain property for a subdomain site', () => {
    expect(pickSite([owner('sc-domain:foxpanel.app')], 'app.foxpanel.app')?.siteUrl).toBe(
      'sc-domain:foxpanel.app',
    )
  })

  it('falls back to a URL-prefix property, ignoring www', () => {
    expect(pickSite([owner('https://foxpanel.app/')], 'www.foxpanel.app')?.siteUrl).toBe(
      'https://foxpanel.app/',
    )
  })

  it('does not match another site', () => {
    expect(pickSite([owner('sc-domain:other.com')], 'foxpanel.app')).toBeNull()
    expect(pickSite([owner('sc-domain:berry.app')], 'foxpanel.app')).toBeNull()
  })

  it('ignores unverified properties', () => {
    const sites = [{ siteUrl: 'sc-domain:foxpanel.app', permissionLevel: 'siteUnverifiedUser' }]
    expect(pickSite(sites, 'foxpanel.app')).toBeNull()
  })

  it('with no website, uses the only verified property', () => {
    expect(pickSite([owner('sc-domain:foxpanel.app')], null)?.siteUrl).toBe('sc-domain:foxpanel.app')
    expect(pickSite([owner('sc-domain:a.com'), owner('sc-domain:b.com')], null)).toBeNull()
  })
})
