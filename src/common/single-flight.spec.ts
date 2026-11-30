import { isRejectedGrantStatus, SingleFlight } from './single-flight'

describe('SingleFlight', () => {
  it('shares one run between concurrent callers of the same key', async () => {
    const flight = new SingleFlight<string>()
    let release!: (v: string) => void
    const work = jest.fn(() => new Promise<string>(r => (release = r)))
    const a = flight.run('c1', work)
    const b = flight.run('c1', work)
    await new Promise(r => setImmediate(r))
    expect(work).toHaveBeenCalledTimes(1)
    release('token')
    await expect(Promise.all([a, b])).resolves.toEqual(['token', 'token'])
    expect(flight.size).toBe(0)
  })

  it('runs different keys independently and starts fresh after settling', async () => {
    const flight = new SingleFlight<number>()
    const work = jest.fn(async () => 1)
    await Promise.all([flight.run('a', work), flight.run('b', work)])
    await flight.run('a', work)
    expect(work).toHaveBeenCalledTimes(3)
  })

  it('shares a rejection and clears the key afterwards', async () => {
    const flight = new SingleFlight<number>()
    const work = jest.fn(async () => {
      throw new Error('invalid_grant')
    })
    const results = await Promise.allSettled([flight.run('a', work), flight.run('a', work)])
    expect(results.map(r => r.status)).toEqual(['rejected', 'rejected'])
    expect(work).toHaveBeenCalledTimes(1)
    expect(flight.size).toBe(0)
  })

  it('treats a synchronous throw as a rejection', async () => {
    const flight = new SingleFlight<number>()
    await expect(
      flight.run('a', () => {
        throw new Error('sync')
      }),
    ).rejects.toThrow('sync')
    expect(flight.size).toBe(0)
  })
})

describe('isRejectedGrantStatus', () => {
  it('is true for 400/401 only', () => {
    expect([400, 401, 403, 429, 500].map(isRejectedGrantStatus)).toEqual([true, true, false, false, false])
  })
})
