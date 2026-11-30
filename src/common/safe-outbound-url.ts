import { lookup } from 'dns/promises'
import { BlockList, isIP } from 'net'

/**
 * Guard for every request to a URL a user supplied (MCP `serverUrl`,
 * self-hosted PostHog `host`, …) — without it the backend can be pointed
 * at its own network: cloud metadata (169.254.169.254), localhost admin
 * ports, other containers on the private network.
 *
 * Rules (`assertSafeOutboundUrl`):
 *   - `https:` only. Exception for local development: when
 *     NODE_ENV !== 'production', `http:` / `https:` to `localhost`,
 *     `*.localhost`, `127.0.0.1` or `[::1]` is allowed (so a dev can point
 *     an MCP connection at a server on their machine). Production never
 *     allows it.
 *   - No credentials in the URL (`https://user:pass@host`).
 *   - The hostname is resolved and EVERY address must be public: private,
 *     loopback, link-local (incl. metadata), CGNAT, multicast, reserved,
 *     documentation and NAT64/6to4/IPv4-mapped forms of those are rejected,
 *     for IPv4 and IPv6.
 *   - `trustedHosts` (exact hostnames, e.g. PostHog Cloud) skip the DNS
 *     check but still need https.
 *
 * Redirects: use `safeFetch`, which sends `redirect: 'manual'` and
 * re-checks every `Location` before following it (max 3 hops).
 *
 * Residual risk (documented, not solved): DNS rebinding between our
 * lookup and fetch's own lookup. Closing it needs a connect-time lookup
 * hook (an undici Agent with `connect.lookup`), which global fetch doesn't
 * expose without adding the `undici` dependency.
 */

export class UnsafeUrlError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnsafeUrlError'
  }
}

const blocked = new BlockList()
// IPv4
for (const [net, prefix] of [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // CGNAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, cloud metadata
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // TEST-NET-1
  ['192.88.99.0', 24], // 6to4 relay anycast
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24], // TEST-NET-3
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved + broadcast
] as const) {
  blocked.addSubnet(net, prefix, 'ipv4')
}
// IPv6 (IPv4-mapped `::ffff:a.b.c.d` is matched against the IPv4 rules by BlockList)
for (const [net, prefix] of [
  ['::', 128], // unspecified
  ['::1', 128], // loopback
  ['64:ff9b::', 96], // NAT64 (embeds an IPv4 address)
  ['64:ff9b:1::', 48], // local-use NAT64
  ['100::', 64], // discard
  ['2001::', 32], // Teredo (embeds an IPv4 address)
  ['2001:db8::', 32], // documentation
  ['2002::', 16], // 6to4 (embeds an IPv4 address)
  ['fc00::', 7], // unique local (incl. AWS metadata fd00:ec2::254)
  ['fe80::', 10], // link-local
  ['fec0::', 10], // deprecated site-local
  ['ff00::', 8], // multicast
] as const) {
  blocked.addSubnet(net, prefix, 'ipv6')
}

export function isBlockedAddress(address: string): boolean {
  const family = isIP(address)
  if (family === 4) return blocked.check(address, 'ipv4')
  if (family === 6) return blocked.check(address, 'ipv6')
  return true // not an IP at all → refuse
}

function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.toLowerCase()
  return (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h === '127.0.0.1' ||
    h === '[::1]' ||
    h === '::1'
  )
}

export interface SafeUrlOptions {
  /** Exact hostnames that are trusted without a DNS check (still https-only). */
  trustedHosts?: readonly string[]
}

/**
 * Throws `UnsafeUrlError` (message safe to show the user) unless `raw` is
 * an allowed outbound URL; returns the parsed URL.
 */
export async function assertSafeOutboundUrl(raw: string, opts: SafeUrlOptions = {}): Promise<URL> {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new UnsafeUrlError('That is not a valid URL.')
  }
  if (url.username || url.password) {
    throw new UnsafeUrlError('URLs with embedded credentials are not allowed.')
  }

  const devLoopback = process.env.NODE_ENV !== 'production' && isLoopbackHostname(url.hostname)
  if (devLoopback) {
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new UnsafeUrlError('Only http(s) URLs are allowed.')
    }
    return url
  }

  if (url.protocol !== 'https:') {
    throw new UnsafeUrlError('Only https:// URLs are allowed.')
  }

  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (opts.trustedHosts?.includes(hostname)) return url

  if (isIP(hostname)) {
    if (isBlockedAddress(hostname)) throw new UnsafeUrlError('That address is not reachable from Databerry.')
    return url
  }

  let addresses: { address: string }[]
  try {
    addresses = (await lookup(hostname, { all: true, verbatim: true })) ?? []
  } catch {
    throw new UnsafeUrlError(`Couldn't resolve ${hostname}.`)
  }
  if (addresses.length === 0 || addresses.some(a => isBlockedAddress(a.address))) {
    throw new UnsafeUrlError('That address is not reachable from Databerry.')
  }
  return url
}

const MAX_REDIRECTS = 3

/**
 * `fetch` for user-supplied URLs: checks the URL, never lets fetch follow
 * redirects on its own, and re-checks each `Location` before following.
 * 301/302/303 turn a non-GET into a body-less GET (fetch semantics);
 * 307/308 keep method and body.
 */
export async function safeFetch(
  raw: string,
  init: RequestInit = {},
  opts: SafeUrlOptions = {},
): Promise<Response> {
  let current = (await assertSafeOutboundUrl(raw, opts)).toString()
  let reqInit: RequestInit = { ...init, redirect: 'manual' }
  for (let hop = 0; ; hop++) {
    const res = await fetch(current, reqInit)
    if (res.status < 300 || res.status >= 400 || !res.headers.get('location')) return res
    if (hop >= MAX_REDIRECTS) throw new UnsafeUrlError('Too many redirects.')
    const next = new URL(res.headers.get('location') as string, current).toString()
    await res.body?.cancel().catch(() => undefined)
    current = (await assertSafeOutboundUrl(next, opts)).toString()
    if ([301, 302, 303].includes(res.status) && (reqInit.method ?? 'GET').toUpperCase() !== 'GET') {
      reqInit = { ...reqInit, method: 'GET', body: undefined }
    }
  }
}

/** Hosts of PostHog Cloud's API. */
export const POSTHOG_CLOUD_HOSTS = ['us.posthog.com', 'eu.posthog.com', 'app.posthog.com'] as const

/**
 * Normalise + validate a PostHog API host: `https://us.posthog.com`,
 * `https://eu.posthog.com`, `https://app.posthog.com`, or a self-hosted
 * https host that passes the public-address checks. Returns the origin
 * (plus any path prefix, no trailing slash).
 */
export async function assertSafePosthogHost(raw: string): Promise<string> {
  const url = await assertSafeOutboundUrl(raw.trim(), { trustedHosts: POSTHOG_CLOUD_HOSTS })
  if (url.search || url.hash) throw new UnsafeUrlError('The PostHog host must not contain ? or #.')
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`
}

export function isPosthogCloudHost(host: string): boolean {
  try {
    return (POSTHOG_CLOUD_HOSTS as readonly string[]).includes(new URL(host).hostname.toLowerCase())
  } catch {
    return false
  }
}
