import { ServiceUnavailableException } from '@nestjs/common'
import { UpdateProjectSettingsBody } from './project-settings.schemas'
import { ProjectSettingsService } from './project-settings.service'

const make = (row: object | null, error: object | null = null) => {
  const upsert = jest.fn().mockResolvedValue({ data: row, error })
  const service = new ProjectSettingsService(
    { findByProjectId: async () => ({ data: row, error: null }), upsert } as never,
    { findOwnerId: async () => ({ data: { user_id: 'u' }, error: null }) } as never,
    {} as never,
  )
  return { service, upsert }
}

describe('project settings keyTiles', () => {
  it('reads null without a row or without the column', async () => {
    expect((await make(null).service.get('p', 'u')).keyTiles).toBeNull()
    expect((await make({ project_id: 'p' }).service.get('p', 'u')).keyTiles).toBeNull()
  })

  it('saves them, and leaves them alone when not given', async () => {
    const { service, upsert } = make({ project_id: 'p', key_tiles: ['visitors'] })
    expect((await service.update('p', 'u', { keyTiles: ['visitors'] })).keyTiles).toEqual(['visitors'])
    expect(upsert.mock.calls[0][0]).toMatchObject({ key_tiles: ['visitors'] })
    await service.update('p', 'u', { conversionEvent: 'signup' })
    expect(upsert.mock.calls[1][0]).not.toHaveProperty('key_tiles')
  })

  it('says which script is missing', async () => {
    const { service } = make(null, { code: 'PGRST204', message: 'no column' })
    await expect(service.update('p', 'u', { keyTiles: [] })).rejects.toThrow(ServiceUnavailableException)
    await expect(service.update('p', 'u', { conversionEvent: 'x' })).rejects.toThrow('no column')
  })

  it('takes at most 20 short names', () => {
    const ok = (keyTiles: unknown) => UpdateProjectSettingsBody.safeParse({ keyTiles }).success
    expect([ok(['a']), ok(null), ok([])]).toEqual([true, true, true])
    expect([ok(Array(21).fill('a')), ok(['a'.repeat(61)]), ok([''])]).toEqual([false, false, false])
  })
})
