# Querying PostHog

Some users have a very large number of PostHog events. Every query we send
to PostHog's `/query/` API (HogQL) follows these rules so the cost and the
response size stay bounded, whatever the account size.

## Rules

1. **Aggregate inside PostHog.** Use `count()`, `count(DISTINCT person_id)`,
   `GROUP BY bucket` and so on in HogQL, and return totals or bucket rows.
   Never pull raw events to count them in Node. The only raw-event query is
   the people timeline sync (`people/sync-connectors/posthog.sync.ts`). It is
   incremental (from a watermark) and returns at most 25,000 rows per run.

2. **Put values in placeholders.** Event names, paths, dates, unix
   timestamps and any other value a user controls go in `values` and are
   referenced as `{name}`:

   ```ts
   client.queryHogql(
     `SELECT count() FROM events WHERE event = {eventName} AND ${tzDateRangeCondition(tz)}`,
     { eventName, ...dateRangeValues(from, to) },
   )
   ```

   PostHog substitutes each value as a typed constant, so it can't break out
   of the query. The one exception is the timezone, because `toTimeZone`
   needs a literal. `safeTzLiteral` / `validTzOrUtc` reduce it to
   `[A-Za-z0-9_/+-]` first. If a value really can't be a placeholder, use
   `escapeStringLiteral`, which escapes the backslash before the quote, or
   `escapeDateLiteral`, which rejects anything that isn't `YYYY-MM-DD`. Both
   are in `views/live/hogql-utils.ts`.

3. **Give every grouped query an explicit `LIMIT`.** If a query has no
   `LIMIT`, PostHog applies a default of 100 rows and silently drops the
   rest. Top-N lists use their N (capped at 250 or 500). Bucket series use
   `HOGQL_MAX_GROUP_ROWS` (10,000).

4. **Order rows so truncation drops the least useful ones.** For a time
   series, use `ORDER BY bucket DESC` (then the largest value first), so the
   oldest buckets are dropped if a cap is ever reached, never the newest.
   Re-sort in code when the caller needs chronological order.

5. **Always bound the time range.** Every events query filters on a date
   range in the user's timezone (`tzDateRangeCondition`). `dateRangeValues`
   rejects ranges longer than `HOGQL_MAX_RANGE_DAYS` (731 days). The
   background queries use fixed windows instead: last-seen covers 365 days,
   the first timeline sync covers 90 days, and later syncs start from the
   watermark.

6. **Paginate with a persisted cursor, not from the top.** The persons scan
   saves its `next` position in `connection_sync_state.cursor`, so each run
   continues where the previous one stopped. A run reads at most 10,000
   persons.

## Recommendations for very large accounts (not built yet)

- **Cache daily aggregates.** Past days don't change, apart from late
  ingestion. We could store `(connection, metric, local date) → value`
  once a day has closed, and query PostHog only for today and yesterday.
  The overview chart, Sources panel and per-view tiles would then read
  mostly from Supabase. `views_values` already does this for single-day
  tile values and could be generalised.
- **Add a coarse UTC bound next to the timezone bound.** For example,
  `toDate(timestamp) BETWEEN {utcFrom} AND {utcTo}`, padded by ±2 days.
  ClickHouse should prune on `toDate(toTimeZone(timestamp, tz))` already,
  because both functions are monotonic. If query profiling shows full
  scans, this extra predicate guarantees partition pruning.
- **Watch the query cost PostHog reports.** Log slow queries. (Built: every
  request times out — 60 s for HogQL — and a 429 / 502-504 is retried once
  after at most 5 s; see `PosthogApiClient.requestJson`.) Use
  async queries (`refresh: 'async'`) for the heaviest breakdowns, such as
  sources by hour over a month.
