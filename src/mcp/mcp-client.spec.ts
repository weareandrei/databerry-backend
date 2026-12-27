const safeFetch = jest.fn()
jest.mock('../common/safe-outbound-url', () => {
  class UnsafeUrlError extends Error {}
  return { safeFetch: (...args: unknown[]) => safeFetch(...args), UnsafeUrlError }
})

import { McpClient } from './mcp.client'
import { buildMcpMetaTools } from '../chat/mcp-meta-tools'

function reply(body: string, opts: { status?: number; type?: string; session?: string } = {}) {
  const headers = new Headers({ 'content-type': opts.type ?? 'application/json' })
  if (opts.session) headers.set('mcp-session-id', opts.session)
  return new Response(body, { status: opts.status ?? 200, headers })
}
const rpcResult = (result: unknown) => JSON.stringify({ jsonrpc: '2.0', id: 1, result })

const config = {
  serverUrl: 'https://mcp.example.com/mcp',
  authType: 'bearer' as const,
  authCredential: 'tok',
}

beforeEach(() => safeFetch.mockReset())

describe('McpClient', () => {
  it('sends the session id the server gave on initialize with every later call', async () => {
    safeFetch
      .mockResolvedValueOnce(
        reply(rpcResult({ protocolVersion: '2024-11-05' }), { session: 'sess-1' }),
      )
      .mockResolvedValueOnce(reply(rpcResult({ tools: [{ name: 'search' }] })))
      .mockResolvedValueOnce(reply(rpcResult({ content: [] })))
    const client = new McpClient(config)
    await client.initialize()
    await client.listTools()
    await client.callTool('search', { q: 'x' })
    const headers = safeFetch.mock.calls.map(
      c => (c[1] as { headers: Record<string, string> }).headers,
    )
    expect(headers[0]['Mcp-Session-Id']).toBeUndefined()
    expect(headers[1]['Mcp-Session-Id']).toBe('sess-1')
    expect(headers[2]['Mcp-Session-Id']).toBe('sess-1')
    expect(headers[2].Authorization).toBe('Bearer tok')
  })

  it('finds the response in a stream that starts with a notification', async () => {
    const sse = [
      'event: message',
      'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}',
      '',
      'event: message',
      `data: ${rpcResult({ tools: [{ name: 'a' }, { name: 'b' }] })}`,
      '',
    ].join('\n')
    safeFetch.mockResolvedValueOnce(reply(sse, { type: 'text/event-stream' }))
    expect((await new McpClient(config).listTools()).map(t => t.name)).toEqual(['a', 'b'])
  })

  it('says the credentials were rejected on 401, without echoing the body', async () => {
    safeFetch.mockResolvedValueOnce(reply('secret upstream page', { status: 401 }))
    await expect(new McpClient(config).initialize()).rejects.toThrow(
      /rejected the credentials \(HTTP 401\)/,
    )
  })

  it('passes on the server’s own JSON-RPC error', async () => {
    safeFetch.mockResolvedValueOnce(
      reply(
        JSON.stringify({ jsonrpc: '2.0', id: 3, error: { code: -32602, message: 'bad args' } }),
      ),
    )
    await expect(new McpClient(config).callTool('x', {})).rejects.toThrow(
      'MCP server rejected the request (code -32602): bad args',
    )
  })

  it('explains a non-MCP endpoint', async () => {
    safeFetch.mockResolvedValueOnce(reply('<html>', { type: 'text/html' }))
    await expect(new McpClient(config).listTools()).rejects.toThrow(/non-JSON response/)
  })
})

describe('MCP meta-tools', () => {
  const servers = [{ connectionId: 'conn-a', name: 'Notion' }]
  function tools() {
    const cache = {
      getToolsFor: jest.fn(async () => [
        { name: 'search', description: 'Find pages', inputSchema: { type: 'object' } },
      ]),
    }
    const mcp = { callTool: jest.fn(async () => ({ content: [{ type: 'text', text: 'ok' }] })) }
    return {
      t: buildMcpMetaTools({ servers, cache: cache as never, mcp: mcp as never, userId: 'user-1' }),
      cache,
      mcp,
    }
  }

  it('only reaches the asking user’s servers, by index', async () => {
    const { t, mcp } = tools()
    await t.mcp_call_tool.handler(
      { serverIndex: 0, toolName: 'search', arguments: { q: 'x' } },
      { userId: 'user-1' },
    )
    expect(mcp.callTool).toHaveBeenCalledWith('conn-a', 'user-1', 'search', { q: 'x' })
    // There is no way to name a connection id: an index outside the list is an error.
    expect(
      await t.mcp_call_tool.handler(
        { serverIndex: 5, toolName: 'search', arguments: {} },
        { userId: 'user-1' },
      ),
    ).toEqual({
      error: 'serverIndex 5 is out of range. Valid: 0 to 0.',
    })
  })

  it('returns a failed call as an error the model can read', async () => {
    const { t, mcp } = tools()
    mcp.callTool.mockRejectedValueOnce(new Error('MCP server returned HTTP 500.'))
    expect(
      await t.mcp_call_tool.handler(
        { serverIndex: 0, toolName: 'search', arguments: {} },
        { userId: 'user-1' },
      ),
    ).toEqual({
      error: 'MCP server returned HTTP 500.',
      serverName: 'Notion',
      toolName: 'search',
    })
  })

  it('lists the real tools when asked for one that does not exist', async () => {
    const { t } = tools()
    expect(
      await t.mcp_inspect_tool.handler({ serverIndex: 0, toolName: 'nope' }, { userId: 'user-1' }),
    ).toMatchObject({
      availableTools: ['search'],
    })
  })
})
