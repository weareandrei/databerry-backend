import { parsePersonsCursor, serializePersonsCursor } from './posthog-persons-cursor'

describe('PostHog persons cursor', () => {
  it('round-trips the path + query of a next URL, dropping the host', () => {
    const raw = serializePersonsCursor(
      'https://evil.example/api/projects/1/persons/?cursor=abc&limit=100',
      'proj-1',
    )
    expect(parsePersonsCursor(raw, 'proj-1')).toBe('/api/projects/1/persons/?cursor=abc&limit=100')
  })

  it('ignores a cursor saved for another project, corrupt JSON and odd paths', () => {
    const raw = serializePersonsCursor('https://us.posthog.com/api/projects/1/persons/?offset=100', 'proj-1')
    expect(parsePersonsCursor(raw, 'proj-2')).toBeNull()
    expect(parsePersonsCursor('{not json', 'proj-1')).toBeNull()
    expect(parsePersonsCursor(JSON.stringify({ v: 1, projectId: 'proj-1', next: '//evil' }), 'proj-1')).toBeNull()
    expect(parsePersonsCursor(null, 'proj-1')).toBeNull()
  })
})
