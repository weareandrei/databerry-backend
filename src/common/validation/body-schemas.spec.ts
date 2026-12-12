import { BadRequestException } from '@nestjs/common'
import { ChatBody, MAX_CHAT_MESSAGE_CHARS, MAX_CHAT_MESSAGES } from '../../chat/chat.schemas'
import {
  CreateConnectionBody,
  UpdateConnectionProjectBody,
} from '../../connections/connections.schemas'
import { CreateViewBody, ReorderViewsBody } from '../../views/views.schemas'
import { ZodPipe } from './zod.pipe'

const PROJECT = '7c9e6679-7425-40de-944b-e07fc1f90ae7'
const FOLDER = '3f2b8c1e-9a4d-4e6f-8b2a-1c5d7e9f0a3b'
const CONN = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d'

describe('POST /chat body', () => {
  const pipe = new ZodPipe(ChatBody)

  it('accepts what useAgentChat sends (extra projectId is stripped)', () => {
    const out = pipe.transform({
      messages: [
        { role: 'user', content: 'How many visitors this week?' },
        { role: 'assistant', content: '' },
        { role: 'user', content: 'And revenue?' },
      ],
      tz: 'Europe/Bucharest',
      projectId: PROJECT,
    })
    expect(out.messages).toHaveLength(3)
    expect(out).not.toHaveProperty('projectId')
    expect(pipe.transform({ messages: [], tz: null }).tz).toBeNull()
  })

  it('keeps the latest turns of a long stored history, starting on a user turn', () => {
    const history = Array.from({ length: 81 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `m${i}`,
    }))
    const out = pipe.transform({ messages: history })
    expect(out.messages.length).toBeLessThanOrEqual(MAX_CHAT_MESSAGES)
    expect(out.messages[0].role).toBe('user')
    expect(out.messages.at(-1)?.content).toBe('m80')
  })

  it('clips an oversized older message but rejects an oversized new prompt', () => {
    const huge = 'x'.repeat(MAX_CHAT_MESSAGE_CHARS + 1)
    const out = pipe.transform({
      messages: [
        { role: 'user', content: huge },
        { role: 'assistant', content: 'Too long' },
        { role: 'user', content: 'short' },
      ],
    })
    expect(out.messages[0].content).toHaveLength(MAX_CHAT_MESSAGE_CHARS)
    expect(() => pipe.transform({ messages: [{ role: 'user', content: huge }] })).toThrow(
      BadRequestException,
    )
  })

  it('rejects a missing messages array, unknown roles and bad timezones', () => {
    expect(() => pipe.transform({})).toThrow(BadRequestException)
    expect(() => pipe.transform({ messages: [{ role: 'system', content: 'hi' }] })).toThrow(
      BadRequestException,
    )
    expect(() => pipe.transform({ messages: [], tz: 'Not/AZone' })).toThrow(BadRequestException)
  })
})

describe('views bodies', () => {
  it('accepts the Widget-shaped createView payload (folderId/value null)', () => {
    const out = new ZodPipe(CreateViewBody).transform({
      projectId: PROJECT,
      folderId: null,
      connectionId: null,
      connectionType: 'composite',
      type: 'project_overview',
      name: 'Overview',
      config: { primaryMetric: 'visitors', secondaryMetric: null },
      value: null,
    })
    expect(out.folderId).toBeNull()
    expect(out).not.toHaveProperty('value')
  })

  it('rejects a non-UUID project, a missing name and an oversized config', () => {
    const pipe = new ZodPipe(CreateViewBody)
    const base = { projectId: PROJECT, connectionType: 'posthog', type: 'pageviews', name: 'Views' }
    expect(() => pipe.transform({ ...base, projectId: 'abc' })).toThrow(BadRequestException)
    expect(() => pipe.transform({ ...base, name: undefined })).toThrow(BadRequestException)
    expect(() => pipe.transform({ ...base, config: { blob: 'x'.repeat(70_000) } })).toThrow(
      BadRequestException,
    )
  })

  it('reorder: accepts root (null) and folder targets, rejects junk ids', () => {
    const pipe = new ZodPipe(ReorderViewsBody)
    expect(
      pipe.transform({ projectId: PROJECT, folderId: null, orderedViewIds: [CONN] }).folderId,
    ).toBeNull()
    expect(
      pipe.transform({ projectId: PROJECT, folderId: FOLDER, orderedViewIds: [] }).folderId,
    ).toBe(FOLDER)
    expect(() =>
      pipe.transform({ projectId: PROJECT, folderId: null, orderedViewIds: ['1; drop'] }),
    ).toThrow(BadRequestException)
  })
})

describe('connections bodies', () => {
  it('accepts the MCP / webhook create payloads', () => {
    const pipe = new ZodPipe(CreateConnectionBody)
    expect(
      pipe.transform({
        name: 'My MCP',
        type: 'mcp',
        projectId: null,
        config: {
          serverUrl: 'https://mcp.example.com',
          authType: 'none',
          authCredential: null,
          authHeaderName: null,
        },
      }).config,
    ).toMatchObject({ authType: 'none' })
    expect(pipe.transform({ name: 'Hooks', type: 'webhook', projectId: PROJECT }).projectId).toBe(
      PROJECT,
    )
  })

  it('rejects a wrong-typed name, a 201-char name and a non-object config', () => {
    const pipe = new ZodPipe(CreateConnectionBody)
    expect(() => pipe.transform({ name: 42, type: 'stripe_manual' })).toThrow(BadRequestException)
    expect(() => pipe.transform({ name: 'n'.repeat(201), type: 'stripe_manual' })).toThrow(
      BadRequestException,
    )
    expect(() =>
      pipe.transform({ name: 'Stripe', type: 'stripe_manual', config: 'sk_live' }),
    ).toThrow(BadRequestException)
  })

  it('move to Common needs an explicit projectId: null', () => {
    const pipe = new ZodPipe(UpdateConnectionProjectBody)
    expect(pipe.transform({ projectId: null }).projectId).toBeNull()
    expect(() => pipe.transform({})).toThrow(BadRequestException)
  })
})
