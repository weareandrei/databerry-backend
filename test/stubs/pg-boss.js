// pg-boss ships as ES modules only, which Jest's CommonJS runtime can't load
// (Node itself can). Unit tests never start the queue; the real-Postgres
// check is test/manual/job-queue-check.js.
class PgBoss {
  constructor() {
    throw new Error('pg-boss is stubbed in unit tests')
  }
}
module.exports = { PgBoss }
