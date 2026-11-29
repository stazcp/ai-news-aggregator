// Real-database checks for pgStore: the only tests that prove atomicity.
// Runs only when TEST_DATABASE_URL is set to a throwaway database (a local
// Postgres reachable by the Neon HTTP driver, or a disposable Neon branch)
// that names itself as a test database (rules in jest.test-db-guard.js).
// jest.setup.js refuses any other URL, and this suite then fails instead of running.
// Applies db/migrations/006_kv_store.sql (idempotent) and only touches rows
// under a per-run key prefix, except the missing-table case, which renames
// summary_cache for a moment.
import { readFileSync } from 'fs'
import { join } from 'path'

const TEST_URL = process.env.TEST_DATABASE_URL
const describeDb = TEST_URL ? describe : describe.skip

if (process.env.TEST_DATABASE_URL_REFUSED) {
  describe('pgStore integration guard', () => {
    it('refuses a TEST_DATABASE_URL without a test marker', () => {
      throw new Error(
        'TEST_DATABASE_URL was refused: its database name must contain "test" or a host label start with "test", ' +
          'and it must differ from DATABASE_URL / POSTGRES_URL'
      )
    })
  })
}

type Store = typeof import('../pgStore')
type Cache = typeof import('../index')
type Sql = ReturnType<typeof import('@/lib/evidence/db').getSql>

describeDb('pgStore against a real database', () => {
  const prefix = `itest-${process.pid}-${Date.now()}:`
  const k = (name: string) => `${prefix}${name}`
  let store: Store
  let cache: Cache
  let sql: Sql
  const envBackup = { ...process.env }

  const expire = (table: string, key: string) =>
    sql.query(`UPDATE ${table} SET expires_at = now() - interval '1 second' WHERE key = $1`, [key])

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_URL
    process.env.CACHE_PREFIX = prefix
    jest.isolateModules(() => {
      store = require('../pgStore')
      cache = require('../index')
      sql = require('@/lib/evidence/db').getSql()
    })
    const file = readFileSync(join(process.cwd(), 'db', 'migrations', '006_kv_store.sql'), 'utf8')
    const statements = file
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n')
      .split(/;\s*\n/)
      .map((s) => s.trim())
      .filter(Boolean)
    for (const statement of statements) await sql.query(statement)
  }, 30_000)

  afterAll(async () => {
    for (const table of ['kv_counters', 'kv_locks', 'summary_cache', 'app_settings']) {
      await sql.query(`DELETE FROM ${table} WHERE starts_with(key, $1)`, [prefix])
    }
    process.env = { ...envBackup }
  })

  it('50 parallel increments of one key end at exactly 50, each count seen once', async () => {
    const counts = await Promise.all(
      Array.from({ length: 50 }, () => store.incrementCounter(k('race'), 600))
    )
    expect([...counts].sort((a, b) => a - b)).toEqual(Array.from({ length: 50 }, (_, i) => i + 1))
    await expect(store.readCounter(k('race'))).resolves.toBe(50)
  }, 30_000)

  it('an expired counter restarts at 1 with a fresh expiry', async () => {
    await store.incrementCounter(k('roll'), 600)
    await store.incrementCounter(k('roll'), 600)
    await expire('kv_counters', k('roll'))
    await expect(store.readCounter(k('roll'))).resolves.toBe(0)
    await expect(store.incrementCounter(k('roll'), 600)).resolves.toBe(1)
    await expect(store.readCounter(k('roll'))).resolves.toBe(1)
  })

  it('20 parallel lock attempts give exactly one winner', async () => {
    const results = await Promise.all(
      Array.from({ length: 20 }, () => store.acquireLock(k('lock'), 60))
    )
    expect(results.filter(Boolean)).toHaveLength(1)
    const ms = await store.lockTtlMs(k('lock'))
    expect(ms).toBeGreaterThan(55_000)
    expect(ms).toBeLessThanOrEqual(60_000)
  }, 30_000)

  it('an expired lock is retaken by exactly one of many racers', async () => {
    await store.acquireLock(k('takeover'), 60)
    await expire('kv_locks', k('takeover'))
    await expect(store.lockTtlMs(k('takeover'))).resolves.toBe(-2)
    const results = await Promise.all(
      Array.from({ length: 20 }, () => store.acquireLock(k('takeover'), 60))
    )
    expect(results.filter(Boolean)).toHaveLength(1)
    await store.releaseLock(k('takeover'))
    await expect(store.acquireLock(k('takeover'), 60)).resolves.toBe(true)
  }, 30_000)

  it('summary cache: get/set, if-absent keeps a live entry, expiry reads as a miss', async () => {
    await expect(store.readSummary(k('s'))).resolves.toBeNull()
    await store.writeSummary(k('s'), 'first', 600)
    await store.writeSummaryIfAbsent(k('s'), 'second', 600)
    await expect(store.readSummary(k('s'))).resolves.toBe('first')
    await expire('summary_cache', k('s'))
    await expect(store.readSummary(k('s'))).resolves.toBeNull()
    await store.writeSummaryIfAbsent(k('s'), 'third', 600)
    await expect(store.readSummary(k('s'))).resolves.toBe('third')
  })

  it('settings round-trip a JSON array', async () => {
    const value = [{ id: 'UC123', title: 'A "quoted" title' }]
    await store.writeSetting(k('channels'), value)
    await expect(store.readSetting(k('channels'))).resolves.toEqual(value)
    await store.writeSetting(k('channels'), [])
    await expect(store.readSetting(k('channels'))).resolves.toEqual([])
  })

  it('clearCacheAll removes summaries only; counters, locks and settings stay', async () => {
    await cache.strictIncrWithTtl('durable:summarize:c', 600)
    await cache.strictSetNx('durable:summarize:lock:x', '1', 60)
    await cache.setDurableData('durable:youtube:selected-channels', [{ id: 'c' }])
    await cache.setCachedSummary('Summary-v3-cluster-x:1', 'text', 600)

    const result = await cache.clearCacheAll()
    expect(result.shared).toBeGreaterThanOrEqual(1)

    await expect(cache.getCachedSummary('Summary-v3-cluster-x:1')).resolves.toBeNull()
    await expect(cache.strictGetNumber('durable:summarize:c')).resolves.toBe(1)
    await expect(cache.strictSetNx('durable:summarize:lock:x', '1', 60)).resolves.toBe(false)
    await expect(cache.getDurableData('durable:youtube:selected-channels')).resolves.toEqual([
      { id: 'c' },
    ])
  })

  it('the sweep removes expired rows and keeps live ones', async () => {
    await store.incrementCounter(k('sweep-dead'), 600)
    await store.incrementCounter(k('sweep-live'), 600)
    await expire('kv_counters', k('sweep-dead'))
    await store.sweepExpired()
    const rows = await sql.query('SELECT key FROM kv_counters WHERE key = ANY($1)', [
      [k('sweep-dead'), k('sweep-live')],
    ])
    expect(rows.map((r) => r.key)).toEqual([k('sweep-live')])
  })

  it('the sweep keeps a row renewed after it expired', async () => {
    await store.incrementCounter(k('renew-c'), 600)
    await expire('kv_counters', k('renew-c'))
    await store.acquireLock(k('renew-l'), 60)
    await expire('kv_locks', k('renew-l'))
    // Renew both, then sweep, and also race a renewal against a sweep
    await expect(store.incrementCounter(k('renew-c'), 600)).resolves.toBe(1)
    await expect(store.acquireLock(k('renew-l'), 60)).resolves.toBe(true)
    await store.sweepExpired()
    await store.incrementCounter(k('renew-race'), 600)
    await expire('kv_counters', k('renew-race'))
    const [, renewed] = await Promise.all([
      store.sweepExpired(),
      store.incrementCounter(k('renew-race'), 600),
    ])
    expect(renewed).toBe(1)
    await expect(store.readCounter(k('renew-c'))).resolves.toBe(1)
    await expect(store.readCounter(k('renew-race'))).resolves.toBe(1)
    expect(await store.lockTtlMs(k('renew-l'))).toBeGreaterThan(55_000)
  })

  it('a missing table is an error, not a miss', async () => {
    await sql.query('ALTER TABLE summary_cache RENAME TO summary_cache_itest_hidden')
    try {
      await expect(store.readSummary(k('s'))).rejects.toMatchObject({ code: '42P01' })
      await expect(cache.getCachedSummary('x')).rejects.toMatchObject({ code: '42P01' })
    } finally {
      await sql.query('ALTER TABLE summary_cache_itest_hidden RENAME TO summary_cache')
    }
  })
})
