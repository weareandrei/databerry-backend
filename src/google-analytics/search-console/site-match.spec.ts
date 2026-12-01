import { pickSite } from './site-match'

const owner = (siteUrl: string) => ({ siteUrl, permissionLevel: 'siteOwner' })

describe('pickSite', () => {
  it('prefers the domain property', () => {
    const sites = [owner('https://www.databerry.app/'), owner('sc-domain:databerry.app')]
    expect(pickSite(sites, 'https://www.databerry.app')?.siteUrl).toBe('sc-domain:databerry.app')
  })

  it('matches a parent domain property for a subdomain site', () => {
    expect(pickSite([owner('sc-domain:databerry.app')], 'app.databerry.app')?.siteUrl).toBe(
      'sc-domain:databerry.app',
    )
  })

  it('falls back to a URL-prefix property, ignoring www', () => {
    expect(pickSite([owner('https://databerry.app/')], 'www.databerry.app')?.siteUrl).toBe(
      'https://databerry.app/',
    )
  })

  it('does not match another site', () => {
    expect(pickSite([owner('sc-domain:other.com')], 'databerry.app')).toBeNull()
    expect(pickSite([owner('sc-domain:berry.app')], 'databerry.app')).toBeNull()
  })

  it('ignores unverified properties', () => {
    const sites = [{ siteUrl: 'sc-domain:databerry.app', permissionLevel: 'siteUnverifiedUser' }]
    expect(pickSite(sites, 'databerry.app')).toBeNull()
  })

  it('with no website, uses the only verified property', () => {
    expect(pickSite([owner('sc-domain:databerry.app')], null)?.siteUrl).toBe('sc-domain:databerry.app')
    expect(pickSite([owner('sc-domain:a.com'), owner('sc-domain:b.com')], null)).toBeNull()
  })
})
