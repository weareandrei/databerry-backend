/**
 * End-to-end check of the job queue (pg-boss) on a real Postgres, run
 * against the COMPILED build — so it also proves production can load
 * pg-boss (an ES-module-only package; needs Node 22.12+).
 *
 *   npm run build
 *   JOBS_DATABASE_URL=postgres://postgres@localhost:5499/jobs_test node test/manual/job-queue-check.js
 *
 * Use a throwaway database: pg-boss creates its `pgboss` schema there.
 */
const assert = require('node:assert/strict')
const { JobsService } = require('../../dist/src/jobs/jobs.service')

if (!process.env.JOBS_DATABASE_URL) {
  console.error('Set JOBS_DATABASE_URL to a throwaway database')
  process.exit(1)
}

const spec = name => ({
  name: `${name}-${Date.now()}`,
  retryLimit: 2,
  retryDelay: 1,
  retryDelayMax: 1,
  expireInSeconds: 60,
  heartbeatSeconds: 10,
  deleteAfterSeconds: 3600,
  concurrency: 2,
})
const sleep = ms => new Promise(r => setTimeout(r, ms))

async function main() {
  const jobs = new JobsService()
  const ok = spec('ok')
  const flaky = spec('flaky')
  const doomed = spec('doomed')
  const slow = spec('slow')

  let flakyCalls = 0
  let slowCalls = 0
  let releaseSlow
  const slowGate = new Promise(r => (releaseSlow = r))

  jobs.register(ok, async ({ n }) => ({ doubled: n * 2 }))
  jobs.register(flaky, async () => {
    flakyCalls++
    if (flakyCalls === 1) throw new Error('first attempt fails')
    return { attempts: flakyCalls }
  })
  jobs.register(doomed, async () => {
    throw new Error('always broken')
  })
  jobs.register(slow, async () => {
    slowCalls++
    await slowGate
  })

  await jobs.onApplicationBootstrap()
  assert.equal(jobs.durable, true, 'queue should be durable')

  // 1. Runs and returns output.
  const id = await jobs.enqueue(ok, 'a', { n: 21 })
  assert.deepEqual(await jobs.waitFor(ok, id, 20_000), { state: 'completed', output: { doubled: 42 } })
  assert.equal(await jobs.pendingJobId(ok, 'a'), null)
  console.log('✓ runs a job and returns its output')

  // 2. Retries a failed attempt.
  const flakyId = await jobs.enqueue(flaky, 'b', {})
  assert.deepEqual(await jobs.waitFor(flaky, flakyId, 30_000), {
    state: 'completed',
    output: { attempts: 2 },
  })
  console.log('✓ retries a failed attempt')

  // 3. Fails for good once retries run out.
  const doomedId = await jobs.enqueue(doomed, 'd', {})
  assert.deepEqual(await jobs.waitFor(doomed, doomedId, 30_000), {
    state: 'failed',
    error: 'always broken',
  })
  console.log('✓ reports failure after the last retry')

  // 4. One job per key: one running, at most one waiting; other keys free.
  const first = await jobs.enqueue(slow, 'c', {})
  for (let i = 0; i < 50 && slowCalls === 0; i++) await sleep(200)
  assert.equal(slowCalls, 1)
  const second = await jobs.enqueue(slow, 'c', {})
  const third = await jobs.enqueue(slow, 'c', {})
  assert.ok(second, 'one follow-up may wait')
  assert.equal(third, null, 'but not two')
  assert.equal(await jobs.pendingJobId(slow, 'c'), first)
  const other = await jobs.enqueue(slow, 'other', {})
  assert.ok(other, 'a different key is not held back')
  releaseSlow()
  assert.equal((await jobs.waitFor(slow, first, 20_000)).state, 'completed')
  assert.equal((await jobs.waitFor(slow, second, 20_000)).state, 'completed')
  assert.equal((await jobs.waitFor(slow, other, 20_000)).state, 'completed')
  assert.equal(slowCalls, 3)
  console.log('✓ one job per key, one follow-up, other keys run in parallel')

  await jobs.beforeApplicationShutdown()
  console.log('\nAll job queue checks passed.')
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
