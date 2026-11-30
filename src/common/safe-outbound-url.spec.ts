jest.mock('dns/promises', () => ({ lookup: jest.fn() }))

import { lookup } from 'dns/promises'
import {
  assertSafeOutboundUrl,
  assertSafePosthogHost,
  isBlockedAddress,
  safeFetch,
  UnsafeUrlError,
} from './safe-outbound-url'

const mockedLookup = lookup as unknown as jest.Mock

describe('isBlockedAddress', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254', // cloud metadata
    '100.64.0.1', // CGNAT
    '0.0.0.0',
    '224.0.0.1',
    '255.255.255.255',
    '::1',
    '::',
    'fe80::1',
    'fc00::1',
    'fd00:ec2::254', // AWS metadata over IPv6
    '::ffff:127.0.0.1', // IPv4-mapped loopback
    '::ffff:a9fe:a9fe', // IPv4-mapped metadata
    '64:ff9b::a9fe:a9fe', // NAT64 of metadata
    'not-an-ip',
  ])('blocks %s', addr => {
    expect(isBlockedAddress(addr)).toBe(true)
  })

  it.each(['8.8.8.8', '1.1.1.1', '172.32.0.1', '2606:4700:4700::1111'])('allows %s', addr => {
    expect(isBlockedAddress(addr)).toBe(false)
  })
})

describe('assertSafeOutboundUrl', () => {
  const env = process.env.NODE_ENV
  afterEach(() => {
    process.env.NODE_ENV = env
    mockedLookup.mockReset()
  })

  it('accepts https URLs that resolve to public addresses', async () => {
    mockedLookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }])
    await expect(assertSafeOutboundUrl('https://mcp.example.com/sse')).resolves.toBeInstanceOf(URL)
  })

  it('rejects hostnames that resolve to ANY private address', async () => {
    mockedLookup.mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.5', family: 4 },
    ])
    await expect(assertSafeOutboundUrl('https://sneaky.example.com')).rejects.toBeInstanceOf(UnsafeUrlError)
  })

  it('rejects http, embedded credentials, private IP literals and unresolvable hosts', async () => {
    await expect(assertSafeOutboundUrl('http://mcp.example.com')).rejects.toThrow(/https/)
    await expect(assertSafeOutboundUrl('https://u:p@mcp.example.com')).rejects.toThrow(/credentials/)
    await expect(assertSafeOutboundUrl('https://169.254.169.254/latest')).rejects.toBeInstanceOf(UnsafeUrlError)
    process.env.NODE_ENV = 'production'
    await expect(assertSafeOutboundUrl('https://[::1]:8080')).rejects.toBeInstanceOf(UnsafeUrlError)
    mockedLookup.mockRejectedValue(new Error('ENOTFOUND'))
    await expect(assertSafeOutboundUrl('https://nope.invalid')).rejects.toThrow(/resolve/)
    await expect(assertSafeOutboundUrl('not a url')).rejects.toBeInstanceOf(UnsafeUrlError)
  })

  it('allows localhost only outside production', async () => {
    process.env.NODE_ENV = 'development'
    await expect(assertSafeOutboundUrl('http://localhost:3010/mcp')).resolves.toBeInstanceOf(URL)
    process.env.NODE_ENV = 'production'
    await expect(assertSafeOutboundUrl('http://localhost:3010/mcp')).rejects.toBeInstanceOf(UnsafeUrlError)
    mockedLookup.mockResolvedValue([{ address: '127.0.0.1', family: 4 }])
    await expect(assertSafeOutboundUrl('https://localhost/mcp')).rejects.toBeInstanceOf(UnsafeUrlError)
  })
})

describe('assertSafePosthogHost', () => {
  afterEach(() => mockedLookup.mockReset())

  it('accepts PostHog Cloud without a DNS lookup and normalises it', async () => {
    await expect(assertSafePosthogHost('https://eu.posthog.com/')).resolves.toBe('https://eu.posthog.com')
    expect(mockedLookup).not.toHaveBeenCalled()
  })

  it('accepts a public self-hosted https host and rejects private ones', async () => {
    mockedLookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }])
    await expect(assertSafePosthogHost('https://posthog.acme.io')).resolves.toBe('https://posthog.acme.io')
    mockedLookup.mockResolvedValue([{ address: '192.168.0.10', family: 4 }])
    await expect(assertSafePosthogHost('https://posthog.internal')).rejects.toBeInstanceOf(UnsafeUrlError)
    await expect(assertSafePosthogHost('http://us.posthog.com')).rejects.toBeInstanceOf(UnsafeUrlError)
  })
})

describe('safeFetch', () => {
  const realFetch = global.fetch
  afterEach(() => {
    global.fetch = realFetch
    mockedLookup.mockReset()
  })

  it('re-checks redirect targets and refuses one that points inside', async () => {
    mockedLookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }])
    global.fetch = jest.fn().mockResolvedValue(
      new Response(null, { status: 302, headers: { location: 'https://169.254.169.254/latest/meta-data' } }),
    ) as unknown as typeof fetch
    await expect(safeFetch('https://mcp.example.com')).rejects.toBeInstanceOf(UnsafeUrlError)
    expect((global.fetch as jest.Mock).mock.calls[0][1].redirect).toBe('manual')
  })

  it('follows a safe redirect', async () => {
    mockedLookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }])
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 307, headers: { location: '/v2' } }))
      .mockResolvedValueOnce(new Response('ok', { status: 200 })) as unknown as typeof fetch
    const res = await safeFetch('https://mcp.example.com/v1', { method: 'POST', body: '{}' })
    expect(res.status).toBe(200)
    expect((global.fetch as jest.Mock).mock.calls[1][0]).toBe('https://mcp.example.com/v2')
    expect((global.fetch as jest.Mock).mock.calls[1][1].method).toBe('POST')
  })
})
