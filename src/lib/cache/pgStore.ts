// Postgres statements behind the cache module: request-limit counters
// (kv_counters), single-flight locks (kv_locks), the on-demand summary cache
// (summary_cache) and app settings (app_settings). Tables: db/migrations/006_kv_store.sql.
//
// Every function throws on any error (network, abort timeout, missing table,
// constraint violation, unexpected result). The cache module decides which
// callers may swallow that. All expiry uses the database clock.
import { after } from 'next/server'
import { getSql } from '@/lib/evidence/db'
import { stripUnstorable } from '@/lib/utils/codePoints'

/** Per-statement abort. The Neon HTTP driver does not retry. */
export const STORE_QUERY_TIMEOUT_MS = 5000
/** Mirrors the CHECK constraint on every key column. */
export const MAX_STORE_KEY_LENGTH = 512
export const SWEEP_INTERVAL_MS = 10 * 60 * 1000
/** Rows deleted per table per batch. */
export const SWEEP_BATCH_SIZE = 500
/** Batches per sweep run; a run repeats only while some table's batch came back full. */
export const SWEEP_MAX_BATCHES = 5

type Row = Record<string, unknown>

async function run(text: string, params: unknown[]): Promise<Row[]> {
  const rows = await getSql().query(text, params, {
    fetchOptions: { signal: AbortSignal.timeout(STORE_QUERY_TIMEOUT_MS) },
  })
  if (!Array.isArray(rows)) throw new Error('Unexpected store result')
  return rows as Row[]
}

function checkKey(key: string): void {
  if (typeof key !== 'string' || key.length === 0 || key.length > MAX_STORE_KEY_LENGTH) {
    throw new Error('Store key is empty or too long')
  }
}

function checkTtl(ttlSeconds: number): void {
  if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 1) {
    throw new Error('Store TTL must be a whole number of seconds >= 1')
  }
}

// ---- Counters ----

const INCREMENT_SQL = `INSERT INTO kv_counters AS c (key, count, expires_at)
VALUES ($1::text, 1, now() + $2::double precision * interval '1 second')
ON CONFLICT (key) DO UPDATE SET
  count      = CASE WHEN c.expires_at <= now() THEN 1 ELSE c.count + 1 END,
  expires_at = CASE WHEN c.expires_at <= now() THEN EXCLUDED.expires_at ELSE c.expires_at END
RETURNING count`

/**
 * Atomic increment. A new or expired row restarts at 1 with `ttlSeconds`;
 * a live row keeps its expiry. Returns the new count.
 */
export async function incrementCounter(key: string, ttlSeconds: number): Promise<number> {
  checkKey(key)
  checkTtl(ttlSeconds)
  const rows = await run(INCREMENT_SQL, [key, ttlSeconds])
  if (rows.length !== 1) throw new Error('Unexpected counter result')
  const count = Number(rows[0].count)
  if (!Number.isSafeInteger(count) || count < 1) throw new Error('Unexpected counter value')
  maybeSweep()
  return count
}

/** Live counter value; 0 when absent or expired. */
export async function readCounter(key: string): Promise<number> {
  checkKey(key)
  const rows = await run(
    'SELECT count FROM kv_counters WHERE key = $1::text AND expires_at > now()',
    [key]
  )
  if (rows.length === 0) return 0
  if (rows.length !== 1) throw new Error('Unexpected counter result')
  const count = Number(rows[0].count)
  if (!Number.isSafeInteger(count) || count < 0) throw new Error('Unexpected counter value')
  return count
}

// ---- Locks ----

const ACQUIRE_LOCK_SQL = `INSERT INTO kv_locks AS l (key, expires_at)
VALUES ($1::text, now() + $2::double precision * interval '1 second')
ON CONFLICT (key) DO UPDATE SET expires_at = EXCLUDED.expires_at
  WHERE l.expires_at <= now()
RETURNING 1 AS acquired`

/** SET NX EX equivalent: true when this call took the lock (new key or expired row). */
export async function acquireLock(key: string, ttlSeconds: number): Promise<boolean> {
  checkKey(key)
  checkTtl(ttlSeconds)
  const rows = await run(ACQUIRE_LOCK_SQL, [key, ttlSeconds])
  if (rows.length > 1) throw new Error('Unexpected lock result')
  const acquired = rows.length === 1
  if (acquired) maybeSweep()
  return acquired
}

/** Remaining lock time in ms; -2 when there is no live lock (as Redis PTTL). */
export async function lockTtlMs(key: string): Promise<number> {
  checkKey(key)
  const rows = await run(
    `SELECT ceil(extract(epoch FROM (expires_at - now())) * 1000)::bigint AS ms
FROM kv_locks WHERE key = $1::text AND expires_at > now()`,
    [key]
  )
  if (rows.length === 0) return -2
  if (rows.length !== 1) throw new Error('Unexpected lock result')
  const ms = Number(rows[0].ms)
  if (!Number.isFinite(ms)) throw new Error('Unexpected lock TTL')
  return ms
}

export async function releaseLock(key: string): Promise<void> {
  checkKey(key)
  await run('DELETE FROM kv_locks WHERE key = $1::text', [key])
}

// ---- Summary cache ----

/** Live summary or null. */
export async function readSummary(key: string): Promise<string | null> {
  checkKey(key)
  const rows = await run(
    'SELECT summary FROM summary_cache WHERE key = $1::text AND expires_at > now()',
    [key]
  )
  if (rows.length === 0) return null
  if (rows.length !== 1 || typeof rows[0].summary !== 'string') {
    throw new Error('Unexpected summary result')
  }
  return rows[0].summary
}

const WRITE_SUMMARY_SQL = `INSERT INTO summary_cache (key, summary, expires_at)
VALUES ($1::text, $2::text, now() + $3::double precision * interval '1 second')
ON CONFLICT (key) DO UPDATE
  SET summary = EXCLUDED.summary, expires_at = EXCLUDED.expires_at, created_at = now()`

export async function writeSummary(key: string, summary: string, ttlSeconds: number): Promise<void> {
  checkKey(key)
  checkTtl(ttlSeconds)
  await run(WRITE_SUMMARY_SQL, [key, summary, ttlSeconds])
}

/** Writes only when no live entry exists; a live entry is never replaced. */
export async function writeSummaryIfAbsent(
  key: string,
  summary: string,
  ttlSeconds: number
): Promise<void> {
  checkKey(key)
  checkTtl(ttlSeconds)
  await run(`${WRITE_SUMMARY_SQL}\n  WHERE summary_cache.expires_at <= now()`, [
    key,
    summary,
    ttlSeconds,
  ])
}

/** Deletes summary rows whose key starts with `prefix`. Returns the count. */
export async function deleteSummariesByPrefix(prefix: string): Promise<number> {
  if (!prefix) throw new Error('Refusing to delete summaries without a prefix')
  const rows = await run(
    `WITH d AS (DELETE FROM summary_cache WHERE starts_with(key, $1::text) RETURNING 1)
SELECT count(*)::int AS n FROM d`,
    [prefix]
  )
  const n = Number(rows[0]?.n)
  if (!Number.isSafeInteger(n)) throw new Error('Unexpected delete result')
  return n
}

// ---- Settings ----

/** Stored JSON value, or null when the key has no row. */
export async function readSetting(key: string): Promise<unknown> {
  checkKey(key)
  const rows = await run('SELECT value FROM app_settings WHERE key = $1::text', [key])
  if (rows.length === 0) return null
  if (rows.length !== 1) throw new Error('Unexpected settings result')
  return rows[0].value
}

export async function writeSetting(key: string, value: unknown): Promise<void> {
  checkKey(key)
  // Strings are cleaned before serializing: a NUL or a lone surrogate passes
  // JSON.stringify as an escape that the ::jsonb cast rejects.
  const json = JSON.stringify(value, (_k, v) => (typeof v === 'string' ? stripUnstorable(v) : v))
  if (typeof json !== 'string') throw new Error('Setting value is not JSON-serializable')
  // jsonb goes in as text with an explicit cast; a raw JS array is not accepted
  await run(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ($1::text, $2::jsonb, now())
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [key, json]
  )
}

// ---- Sweep ----

// The outer `expires_at < now()` is re-checked against a row that a concurrent
// increment or lock takeover just renewed, so a live row is never deleted.
const SWEEP_SQL = `WITH c AS (
  DELETE FROM kv_counters WHERE expires_at < now()
    AND key IN (SELECT key FROM kv_counters WHERE expires_at < now() LIMIT $1::int)
  RETURNING 1),
l AS (
  DELETE FROM kv_locks WHERE expires_at < now()
    AND key IN (SELECT key FROM kv_locks WHERE expires_at < now() LIMIT $1::int)
  RETURNING 1),
s AS (
  DELETE FROM summary_cache WHERE expires_at < now()
    AND key IN (SELECT key FROM summary_cache WHERE expires_at < now() LIMIT $1::int)
  RETURNING 1)
SELECT (SELECT count(*) FROM c)::int AS counters,
       (SELECT count(*) FROM l)::int AS locks,
       (SELECT count(*) FROM s)::int AS summaries`

let lastSweepAt = 0

/**
 * Deletes expired rows in batches, repeating while a batch came back full, up
 * to SWEEP_MAX_BATCHES. Never throws.
 */
export async function sweepExpired(): Promise<void> {
  try {
    for (let batch = 0; batch < SWEEP_MAX_BATCHES; batch++) {
      const [row] = await run(SWEEP_SQL, [SWEEP_BATCH_SIZE])
      const full = ['counters', 'locks', 'summaries'].some(
        (table) => Number(row?.[table]) >= SWEEP_BATCH_SIZE
      )
      if (!full) return
    }
  } catch (error) {
    console.warn('⚠️ [store] Sweep failed:', (error as Error)?.message ?? error)
  }
}

/**
 * Schedules sweepExpired() at most once per SWEEP_INTERVAL_MS per instance,
 * after the response when called inside a request (Next's after()), otherwise
 * in the background. The timestamp is taken before the attempt, so a slow or
 * failing sweep is not retried on every request. Never throws, never waits.
 */
export function maybeSweep(now = Date.now()): void {
  if (now - lastSweepAt < SWEEP_INTERVAL_MS) return
  lastSweepAt = now
  try {
    after(sweepExpired)
  } catch {
    // Outside a request scope (scripts, tests)
    void sweepExpired()
  }
}

/** Test helper: lets the next maybeSweep() run. */
export function resetSweepTimer(): void {
  lastSweepAt = 0
}
