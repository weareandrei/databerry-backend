/**
 * PostgREST (Supabase) silently caps every response at `max-rows`
 * (1,000 by default) — a query without `.range()` that matches more rows
 * just returns the first 1,000, with no error. Anything that feeds a total
 * or a chart bucket must page through ALL rows; use this helper.
 *
 * `page(from, to)` must build the query fresh for each call and apply
 * `.range(from, to)` plus a deterministic `.order(...)` (otherwise pages
 * can overlap or skip rows). Stops at the first short page.
 */
export const PAGE_SIZE = 1000

/** Safety valve: 500 pages = 500k rows. Throws rather than returning a silently partial sum. */
const MAX_PAGES = 500

export async function fetchAllPages<T>(
  page: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
  pageSize = PAGE_SIZE,
): Promise<T[]> {
  const out: T[] = []
  for (let i = 0; i < MAX_PAGES; i++) {
    const from = i * pageSize
    const { data, error } = await page(from, from + pageSize - 1)
    if (error) throw new Error(error.message)
    const rows = data ?? []
    out.push(...rows)
    if (rows.length < pageSize) return out
  }
  throw new Error(`fetchAllPages: more than ${MAX_PAGES * pageSize} rows — refusing to return a partial result`)
}

/** Split `items` into chunks of `size` (for `.in()` filters, which go in the URL). */
export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}
