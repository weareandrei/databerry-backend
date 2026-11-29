import { chunk, fetchAllPages } from './paginate'

function fakeTable(total: number) {
  const rows = Array.from({ length: total }, (_, i) => ({ id: i }))
  const calls: [number, number][] = []
  const page = async (from: number, to: number) => {
    calls.push([from, to])
    return { data: rows.slice(from, to + 1), error: null }
  }
  return { page, calls }
}

describe('fetchAllPages', () => {
  it('returns every row past the 1,000-row cap', async () => {
    const { page, calls } = fakeTable(2500)
    const out = await fetchAllPages(page)
    expect(out).toHaveLength(2500)
    expect(calls).toEqual([
      [0, 999],
      [1000, 1999],
      [2000, 2999],
    ])
  })

  it('makes one extra request when the total is an exact multiple of the page size', async () => {
    const { page, calls } = fakeTable(2000)
    expect(await fetchAllPages(page)).toHaveLength(2000)
    expect(calls).toHaveLength(3)
  })

  it('handles empty results and null data', async () => {
    expect(await fetchAllPages(async () => ({ data: null, error: null }))).toEqual([])
  })

  it('throws on a query error instead of returning a partial sum', async () => {
    await expect(
      fetchAllPages(async () => ({ data: null, error: { message: 'boom' } })),
    ).rejects.toThrow('boom')
  })
})

describe('chunk', () => {
  it('splits into fixed-size pieces', () => {
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]])
    expect(chunk([], 3)).toEqual([])
  })
})
