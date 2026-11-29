// Cache module: the only door to cached and stored state.
//
// - getCachedData / setCachedData: per-instance memory only, bounded.
// - Strict counter and lock primitives, durable settings and the summary cache:
//   Postgres (src/lib/cache/pgStore.ts) when DATABASE_URL or POSTGRES_URL is set.
//
// Store selection is evaluated per call:
//   DB URL set             -> Postgres; strict, durable and summary-read errors are thrown
//   no DB URL, on Vercel   -> strict, durable and summary reads throw; never memory
//   no DB URL, off Vercel  -> per-instance memory (tests, bare local dev)
import * as pgStore from './pgStore'

type MemoryEntry = { data: any; expires: number; pinned?: boolean }

/** Upper bound on entries per memory map; the oldest are dropped first. */
export const MEMORY_CACHE_MAX_ENTRIES = 2000

/**
 * Homepage snapshot keys (src/lib/homepage/dbHomepage.ts, the legacy
 * snapshot): never evicted by the entry cap, only by their TTL, so a burst of
 * other keys cannot push out the copy served when the DB read fails.
 */
export const EVICTION_EXEMPT_KEYS: ReadonlySet<string> = new Set([
  'homepage-db-result',
  'homepage-db-last-good',
  'homepage-db-last-good-written',
  'homepage-result',
])

// Generic cache (getCachedData / setCachedData)
const memoryCache = new Map<string, MemoryEntry>()
// Local stand-ins for the Postgres tables, used only off Vercel without a DB URL
const localCounters = new Map<string, MemoryEntry>()
const localLocks = new Map<string, MemoryEntry>()
const localSummaries = new Map<string, MemoryEntry>()
const localSettings = new Map<string, any>()

const hasDatabaseUrl = () => !!(process.env.DATABASE_URL || process.env.POSTGRES_URL)

function assertLocalStoreAllowed(): void {
  if (process.env.VERCEL) throw new Error('Store is not configured (no DATABASE_URL)')
}

// Get cache prefix from environment - auto-detect if not set
const getCachePrefix = () => {
  // Allow manual override
  if (process.env.CACHE_PREFIX) {
    return process.env.CACHE_PREFIX
  }

  // Auto-detect based on environment
  const nodeEnv = process.env.NODE_ENV
  const vercelEnv = process.env.VERCEL_ENV // Vercel's environment indicator

  // Debug logging (only in development)
  if (nodeEnv === 'development') {
    console.log(`🔧 Cache prefix detection: NODE_ENV=${nodeEnv}, VERCEL_ENV=${vercelEnv}`)
  }

  // Production
  if (nodeEnv === 'production' && vercelEnv === 'production') {
    return 'prod:'
  }

  // Preview/Staging (Vercel preview deployments)
  if (vercelEnv === 'preview') {
    const branchName =
      process.env.VERCEL_GIT_COMMIT_REF?.replace(/[^a-zA-Z0-9-]/g, '-') || 'preview'
    return `staging-${branchName}:`
  }

  // Development (local development with `npm run dev`)
  if (nodeEnv === 'development') {
    return 'dev:'
  }

  // Fallback for any other case
  return 'local:'
}

// Helper to add prefix to keys
const prefixKey = (key: string, prefix = getCachePrefix()) => `${prefix}${key}`

/**
 * Segment used in the keys of counters, locks and settings. Those live in
 * their own tables, so a cache clear cannot reach them regardless of the key.
 */
export const DURABLE_KEY_SEGMENT = 'durable:'

// ---- Memory helpers ----

function readEntry(map: Map<string, MemoryEntry>, key: string): MemoryEntry | null {
  const entry = map.get(key)
  if (!entry) return null
  if (entry.expires <= Date.now()) {
    map.delete(key)
    return null
  }
  return entry
}

/** Drops expired entries, writes, then evicts the oldest unpinned entries beyond the cap. */
function writeEntry(
  map: Map<string, MemoryEntry>,
  key: string,
  data: any,
  ttlSeconds: number,
  pinned = false
) {
  const now = Date.now()
  for (const [k, entry] of map) {
    if (entry.expires <= now) map.delete(k)
  }
  map.delete(key) // re-insert so Map order stays oldest-first
  map.set(key, { data, expires: now + ttlSeconds * 1000, pinned })
  if (map.size <= MEMORY_CACHE_MAX_ENTRIES) return
  for (const [k, entry] of map) {
    if (map.size <= MEMORY_CACHE_MAX_ENTRIES) break
    if (!entry.pinned) map.delete(k)
  }
}

// ---- Generic cache: memory only ----

export async function getCachedData(key: string): Promise<any> {
  return readEntry(memoryCache, prefixKey(key))?.data ?? null
}

export async function setCachedData(key: string, data: any, ttlSeconds: number): Promise<void> {
  writeEntry(memoryCache, prefixKey(key), data, ttlSeconds, EVICTION_EXEMPT_KEYS.has(key))
}

// ---- Durable settings ----

/**
 * Strict read for durable config. A store error is thrown instead of read as
 * "nothing stored", so an outage cannot look like legitimately empty state.
 */
export async function getDurableData(key: string): Promise<any> {
  const prefixedKey = prefixKey(key)
  if (hasDatabaseUrl()) return pgStore.readSetting(prefixedKey)
  assertLocalStoreAllowed()
  return localSettings.has(prefixedKey) ? localSettings.get(prefixedKey) : null
}

/**
 * Strict write counterpart of getDurableData: a store error is thrown, so a
 * save is never acknowledged from per-instance memory. Settings do not expire;
 * `_ttlSeconds` is accepted for the existing callers and ignored.
 */
export async function setDurableData(key: string, data: any, _ttlSeconds?: number): Promise<void> {
  const prefixedKey = prefixKey(key)
  if (hasDatabaseUrl()) return pgStore.writeSetting(prefixedKey, data)
  assertLocalStoreAllowed()
  localSettings.set(prefixedKey, data)
}

// ---- Strict counter / lock primitives ----
// These throw on any store error and never fall back to memory while a DB URL
// is set. Without one they use per-instance memory off Vercel only.

/** Atomic increment; a new or expired key gets `ttlSeconds`. Returns the new value. */
export async function strictIncrWithTtl(key: string, ttlSeconds: number): Promise<number> {
  const prefixedKey = prefixKey(key)
  if (hasDatabaseUrl()) return pgStore.incrementCounter(prefixedKey, ttlSeconds)
  assertLocalStoreAllowed()
  const entry = readEntry(localCounters, prefixedKey)
  const next = (Number(entry?.data) || 0) + 1
  localCounters.set(prefixedKey, {
    data: next,
    expires: entry ? entry.expires : Date.now() + ttlSeconds * 1000,
  })
  return next
}

/** Live counter value; 0 when the key is absent. */
export async function strictGetNumber(key: string): Promise<number> {
  const prefixedKey = prefixKey(key)
  if (hasDatabaseUrl()) return pgStore.readCounter(prefixedKey)
  assertLocalStoreAllowed()
  return Number(readEntry(localCounters, prefixedKey)?.data) || 0
}

/** Lock with expiry (SET NX EX). True when this call took it. `value` is not stored. */
export async function strictSetNx(key: string, value: string, ttlSeconds: number): Promise<boolean> {
  const prefixedKey = prefixKey(key)
  if (hasDatabaseUrl()) return pgStore.acquireLock(prefixedKey, ttlSeconds)
  assertLocalStoreAllowed()
  if (readEntry(localLocks, prefixedKey)) return false
  localLocks.set(prefixedKey, { data: value, expires: Date.now() + ttlSeconds * 1000 })
  return true
}

/** Remaining lock time in milliseconds; -2 when there is no live lock. */
export async function strictPttl(key: string): Promise<number> {
  const prefixedKey = prefixKey(key)
  if (hasDatabaseUrl()) return pgStore.lockTtlMs(prefixedKey)
  assertLocalStoreAllowed()
  const entry = readEntry(localLocks, prefixedKey)
  return entry ? entry.expires - Date.now() : -2
}

/** Releases a lock. */
export async function strictDel(key: string): Promise<void> {
  const prefixedKey = prefixKey(key)
  if (hasDatabaseUrl()) return pgStore.releaseLock(prefixedKey)
  assertLocalStoreAllowed()
  localLocks.delete(prefixedKey)
}

// ---- Summary cache ----

/**
 * Live summary or null. Strict: any store error is thrown, and on Vercel
 * without a DB URL this throws, so callers can fail closed.
 */
export async function getCachedSummary(key: string): Promise<string | null> {
  const prefixedKey = prefixKey(key)
  if (hasDatabaseUrl()) return pgStore.readSummary(prefixedKey)
  assertLocalStoreAllowed()
  const data = readEntry(localSummaries, prefixedKey)?.data
  return typeof data === 'string' ? data : null
}

let summaryWriteFailureLogged = false

function logSummaryWriteFailure(error: unknown): void {
  // Once per instance: every memo miss seeds several keys
  if (summaryWriteFailureLogged) return
  summaryWriteFailureLogged = true
  console.warn('⚠️ [cache] Summary cache write failed:', (error as Error)?.message ?? error)
}

async function writeSummary(
  key: string,
  summary: string,
  ttlSeconds: number,
  onlyIfAbsent: boolean
): Promise<void> {
  const prefixedKey = prefixKey(key)
  if (hasDatabaseUrl()) {
    try {
      await (onlyIfAbsent
        ? pgStore.writeSummaryIfAbsent(prefixedKey, summary, ttlSeconds)
        : pgStore.writeSummary(prefixedKey, summary, ttlSeconds))
    } catch (error) {
      logSummaryWriteFailure(error)
    }
    return
  }
  // Reads throw on Vercel without a DB URL, so a memory copy would never be served
  if (process.env.VERCEL) return
  if (onlyIfAbsent && readEntry(localSummaries, prefixedKey)) return
  writeEntry(localSummaries, prefixedKey, summary, ttlSeconds)
}

/** Stores a summary. Never throws: a failed write is logged and dropped. */
export async function setCachedSummary(
  key: string,
  summary: string,
  ttlSeconds: number
): Promise<void> {
  return writeSummary(key, summary, ttlSeconds, false)
}

/** As setCachedSummary, but never replaces a live entry. Never throws. */
export async function setCachedSummaryIfAbsent(
  key: string,
  summary: string,
  ttlSeconds: number
): Promise<void> {
  return writeSummary(key, summary, ttlSeconds, true)
}

// ---- Purge ----

/**
 * Generic keys no purge removes: the homepage last-good copy is what an
 * instance serves while the DB is down, so clearing the cache during an outage
 * must not blank the page. Its TTL still expires it.
 */
export const CLEAR_PRESERVED_KEYS: ReadonlySet<string> = new Set(['homepage-db-last-good'])

function clearMemoryWhere(match: (key: string) => boolean): number {
  let cleared = 0
  const preserved = new Set([...CLEAR_PRESERVED_KEYS].map((key) => prefixKey(key)))
  for (const map of [memoryCache, localSummaries]) {
    for (const key of [...map.keys()]) {
      if (map === memoryCache && preserved.has(key)) continue
      if (match(key)) {
        map.delete(key)
        cleared++
      }
    }
  }
  return cleared
}

/**
 * Clears this instance's generic cache and local summaries. Counters, locks,
 * settings and Postgres rows are untouched; clearCacheAll() also clears the
 * shared summary cache.
 */
export function clearCache(): void {
  clearMemoryWhere(() => true)
  console.log('🗑️ In-memory cache cleared')
}

/** Clears in-memory entries whose key contains `pattern`. */
export function clearCacheByPattern(pattern: string): number {
  const clearedCount = clearMemoryWhere((key) => key.includes(pattern))
  console.log(`🗑️ Cleared ${clearedCount} in-memory cache entries matching pattern: ${pattern}`)
  return clearedCount
}

/**
 * Clears in-memory entries and shared summary_cache rows under `prefix`
 * (default: this environment's prefix). Never touches counters, locks or
 * settings. A failed shared delete is logged and reported as 0.
 */
export async function clearCacheAll(prefix?: string): Promise<{ memory: number; shared: number }> {
  const cachePrefix = prefix || getCachePrefix()
  const memory = clearMemoryWhere((key) => key.startsWith(cachePrefix))
  let shared = 0
  if (hasDatabaseUrl()) {
    try {
      shared = await pgStore.deleteSummariesByPrefix(cachePrefix)
      console.log(`🗑️ Cleared ${shared} shared summary rows with prefix: ${cachePrefix}`)
    } catch (error) {
      console.error('❌ Failed to clear shared summary rows:', (error as Error)?.message ?? error)
    }
  }
  return { memory, shared }
}
