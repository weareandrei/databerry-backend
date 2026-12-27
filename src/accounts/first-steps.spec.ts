import { FirstStepsService } from './first-steps.service'

const make = (views: object, decisions: object) => {
  const countByUserExceptTypes = jest.fn().mockResolvedValue(views)
  const service = new FirstStepsService(
    { countByUserExceptTypes } as never,
    { countByUser: async () => decisions } as never,
  )
  return { service, countByUserExceptTypes }
}

describe('FirstStepsService', () => {
  it("doesn't count the views every project starts with", async () => {
    const { service, countByUserExceptTypes } = make({ count: 0 }, { count: 2 })
    expect(await service.get('u')).toEqual({ createdView: false, markedDecision: true })
    expect(countByUserExceptTypes).toHaveBeenCalledWith('u', [
      'project_overview',
      'project_overview_sources',
    ])
  })

  it('says no decision when the table is missing, but not when the read fails', async () => {
    const missing = { count: null, error: { message: '' }, status: 404 }
    expect(await make({ count: 1 }, missing).service.get('u')).toEqual({
      createdView: true,
      markedDecision: false,
    })
    const failed = { count: null, error: { message: 'down' }, status: 500 }
    await expect(make({ count: 1 }, failed).service.get('u')).rejects.toThrow('down')
  })
})
