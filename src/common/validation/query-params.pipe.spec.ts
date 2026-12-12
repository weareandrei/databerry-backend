import { BadRequestException } from '@nestjs/common'
import { QueryParamsPipe } from './query-params.pipe'

describe('QueryParamsPipe', () => {
  const pipe = new QueryParamsPipe()
  const q = (data: string, value: unknown) => pipe.transform(value, { type: 'query', data })

  it.each([
    ['projectId', '3f2b8c1e-5d4a-4b6c-9e8f-0a1b2c3d4e5f'],
    ['dateFrom', '2026-02-28'],
    ['dateTo', '2024-02-29'],
    ['tz', 'Europe/Moscow'],
    ['tz', 'UTC'],
    ['limit', '50'],
  ])('passes a valid %s', (name, value) => {
    expect(q(name, value)).toBe(value)
  })

  it.each([
    ['projectId', 'abc'],
    ['connectionId', "1' OR 1=1"],
    ['dateFrom', '2026-02-30'],
    ['dateTo', '12/01/2026'],
    ['tz', 'Not/AZone'],
    ['limit', '0'],
    ['limit', '5000'],
    ['limit', '1.5'],
  ])('rejects %s=%s with a 400', (name, value) => {
    expect(() => q(name, value)).toThrow(BadRequestException)
  })

  it('rejects a repeated param', () => {
    expect(() => q('projectId', ['a', 'b'])).toThrow(BadRequestException)
  })

  it('treats empty as absent and leaves other params and non-query args alone', () => {
    expect(q('dateFrom', '')).toBeUndefined()
    expect(q('projectId', undefined)).toBeUndefined()
    expect(q('search', 'anything at all')).toBe('anything at all')
    expect(pipe.transform('x', { type: 'param', data: 'projectId' })).toBe('x')
    expect(pipe.transform({ a: 1 }, { type: 'query' })).toEqual({ a: 1 })
  })
})
