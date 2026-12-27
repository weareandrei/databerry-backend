import { ShortCache } from './short-cache'

describe('ShortCache', () => {
  afterEach(() => jest.useRealTimers())

  it('loads once until the time is up', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick'] })
    const cache = new ShortCache<number>(1000)
    const load = jest.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(2)
    expect(await cache.get('a', load)).toBe(1)
    expect(await cache.get('a', load)).toBe(1)
    jest.advanceTimersByTime(1001)
    expect(await cache.get('a', load)).toBe(2)
  })

  it('shares a running load, keeps keys apart and forgets failures', async () => {
    const cache = new ShortCache<number>(1000)
    const load = jest.fn(async () => 1)
    await Promise.all([cache.get('a', load), cache.get('a', load)])
    expect(load).toHaveBeenCalledTimes(1)
    await cache.get('b', load)
    expect(load).toHaveBeenCalledTimes(2)
    await expect(cache.get('c', () => Promise.reject(new Error('x')))).rejects.toThrow('x')
    expect(await cache.get('c', load)).toBe(1)
  })

  it('drops the oldest entry when full', async () => {
    const cache = new ShortCache<string>(1000, 2)
    for (const key of ['a', 'b', 'c']) await cache.get(key, async () => key)
    const again = jest.fn(async () => 'new')
    await cache.get('c', again)
    expect(again).not.toHaveBeenCalled()
    await cache.get('a', again)
    expect(again).toHaveBeenCalledTimes(1)
  })
})
