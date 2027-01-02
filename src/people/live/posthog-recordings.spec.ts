import { gzipSync } from 'node:zlib'
import {
  decompressEvent,
  fetchRecordingEnabled,
  isValidRecordingId,
  parseSnapshotLines,
} from './posthog-recordings'

/** posthog-js packs a field as gzip bytes in a latin1 string. */
const pack = (v: unknown) => gzipSync(Buffer.from(JSON.stringify(v))).toString('latin1')

describe('posthog recordings', () => {
  it('unpacks a compressed full snapshot', () => {
    const node = { type: 0, childNodes: [], id: 1 }
    const ev = decompressEvent({ type: 2, timestamp: 5, cv: '2024-10', data: pack({ node, initialOffset: { top: 0, left: 0 } }) })
    expect(ev).toEqual({ type: 2, timestamp: 5, data: { node, initialOffset: { top: 0, left: 0 } } })
  })

  it('unpacks a compressed mutation', () => {
    const ev = decompressEvent({
      type: 3,
      timestamp: 6,
      cv: '2024-10',
      data: { source: 0, adds: pack([{ parentId: 1 }]), removes: pack([]), texts: pack([]), attributes: pack([]) },
    })
    expect(ev).toEqual({ type: 3, timestamp: 6, data: { source: 0, adds: [{ parentId: 1 }], removes: [], texts: [], attributes: [] } })
  })

  it('reads both line shapes, labels windows and sorts by time', () => {
    const text = [
      JSON.stringify(['w1', { type: 3, timestamp: 20, data: { source: 2 } }]),
      '',
      'not json',
      JSON.stringify({ window_id: 'w2', data: [{ type: 4, timestamp: 10, data: {} }] }),
    ].join('\n')
    const events = parseSnapshotLines(text)
    expect(events.map(e => [e.windowId, e.timestamp])).toEqual([
      ['w2', 10],
      ['w1', 20],
    ])
  })

  it('keeps an event whose field will not unpack', () => {
    const ev = { type: 2, timestamp: 1, cv: '2024-10', data: 'garbage' }
    expect(decompressEvent(ev)).toBe(ev)
  })

  it('only accepts id characters in recording ids', () => {
    expect(isValidRecordingId('0190a1b2-c3d4-7e5f')).toBe(true)
    expect(isValidRecordingId('../x')).toBe(false)
  })
})

describe('fetchRecordingEnabled', () => {
  const clientAnswering = (project: unknown) =>
    ({ getJson: jest.fn().mockResolvedValue(project) }) as never

  it('reads the project setting', async () => {
    expect(await fetchRecordingEnabled(clientAnswering({ session_recording_opt_in: false }))).toBe(false)
    expect(await fetchRecordingEnabled(clientAnswering({ session_recording_opt_in: true }))).toBe(true)
  })

  it('says nothing when PostHog leaves the setting out', async () => {
    expect(await fetchRecordingEnabled(clientAnswering({}))).toBeNull()
  })
})
