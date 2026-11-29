// Shared cache adapter: prefers Upstash Redis (@upstash/redis) if configured,
// otherwise uses in-memory Map. This preserves the same API across the app.
import { Redis } from '@upstash/redis'
import { ENV_DEFAULTS, envBool, envString } from '@/lib/config/env'

// Allow forcing Redis off via env for local testing
const DISABLE_REDIS = envBool('CACHE_DISABLE_REDIS', ENV_DEFAULTS.cacheDisableRedis)

let redis: Redis | null = null
// Same connection, one retry instead of the client's default five with
// backoff: used by the strict primitives and getCachedDataLowRetry, which sit
// on a request path and must fail fast.
let lowRetryRedis: Redis | null = null
// Redis.fromEnv only warns when the variables are missing and returns a client
// that fails every call, so the clients are created only when both are set.
const hasRedisEnv = () =>
  !!(process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL) &&
  !!(process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN)

try {
  if (!DISABLE_REDIS && hasRedisEnv()) {
    redis = Redis.fromEnv()
    lowRetryRedis = Redis.fromEnv({ retry: { retries: 1 } })
  }
} catch (error) {
  redis = null
  lowRetryRedis = null
  console.warn(
    '⚠️ Redis initialization failed. Falling back to in-memory cache only.',
    (error as Error)?.message ?? error
  )
}

const memoryCache = new Map<string, { data: any; expires: number }>()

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
 * Keys containing this segment hold durable user config (e.g. the YouTube channel
 * selection) rather than re-derivable cached data. The purge helpers below skip
 * them so a routine cache clear cannot silently wipe configuration.
 */
export const DURABLE_KEY_SEGMENT = 'durable:'

const getCacheReadPrefixes = (): string[] => {
  const primary = getCachePrefix()
  const fallbacks = envString(
    'CACHE_READ_FALLBACK_PREFIXES',
    ENV_DEFAULTS.cacheReadFallbackPrefixes
  )
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)

  return Array.from(new Set([primary, ...fallbacks]))
}

async function readCachedData(client: Redis | null, key: string): Promise<any> {
  // Redis first (cross-instance)
  if (client) {
    for (const prefix of getCacheReadPrefixes()) {
      try {
        const value = await client.get(prefixKey(key, prefix))
        if (value !== null && value !== undefined) return value
      } catch {}
    }
  }
  // Memory cache fallback (per instance)
  for (const prefix of getCacheReadPrefixes()) {
    const cached = memoryCache.get(prefixKey(key, prefix))
    if (cached && cached.expires > Date.now()) return cached.data
  }
  return null
}

export async function getCachedData(key: string): Promise<any> {
  return readCachedData(redis, key)
}

/** getCachedData with at most one Redis retry; errors still read as a miss. */
export async function getCachedDataLowRetry(key: string): Promise<any> {
  return readCachedData(lowRetryRedis, key)
}

/**
 * Strict read for durable config keys. Unlike getCachedData, a Redis error is
 * thrown instead of masked as a miss, so callers can tell "store unreachable"
 * from "nothing stored" and avoid treating an outage as legitimately empty state.
 */
export async function getDurableData(key: string): Promise<any> {
  if (redis) {
    for (const prefix of getCacheReadPrefixes()) {
      const value = await redis.get(prefixKey(key, prefix))
      if (value !== null && value !== undefined) return value
    }
  }
  // Memory fallback (serves the Redis-unconfigured case off Vercel only;
  // durable writes never land here when Redis is configured — setDurableData
  // rethrows instead)
  assertStrictMemoryAllowed()
  for (const prefix of getCacheReadPrefixes()) {
    const cached = memoryCache.get(prefixKey(key, prefix))
    if (cached && cached.expires > Date.now()) return cached.data
  }
  return null
}

/**
 * Strict write counterpart of getDurableData: a Redis write error is thrown
 * instead of silently degrading to per-instance memory, so callers never
 * acknowledge a durable save that Redis did not accept (the stale Redis value
 * would shadow the memory copy again once Redis recovers).
 */
export async function setDurableData(key: string, data: any, ttlSeconds: number): Promise<void> {
  const prefixedKey = prefixKey(key)
  if (redis) {
    await redis.set(prefixedKey, data, { ex: ttlSeconds })
    return
  }
  // Per-instance memory would acknowledge a write other instances never see
  assertStrictMemoryAllowed()
  memoryCache.set(prefixedKey, { data, expires: Date.now() + ttlSeconds * 1000 })
}

// ---- Strict counter / lock primitives ----
// Unlike getCachedData/setCachedData these throw on any Redis error and never
// degrade to memory while Redis is configured. With no Redis client they use
// per-instance memory only outside Vercel; on Vercel they throw.

// INCR, and set the TTL in the same atomic step whenever the key has none.
const INCR_WITH_TTL_SCRIPT = `local v = redis.call('INCR', KEYS[1])
if redis.call('TTL', KEYS[1]) < 0 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return v`

function assertStrictMemoryAllowed(): void {
  if (process.env.VERCEL) throw new Error('Redis is not configured')
}

function readMemoryEntry(prefixedKey: string): { data: any; expires: number } | null {
  const entry = memoryCache.get(prefixedKey)
  if (!entry) return null
  if (entry.expires <= Date.now()) {
    memoryCache.delete(prefixedKey)
    return null
  }
  return entry
}

/** Atomic INCR; the key gets `ttlSeconds` when it has no TTL. Returns the new value. */
export async function strictIncrWithTtl(key: string, ttlSeconds: number): Promise<number> {
  const prefixedKey = prefixKey(key)
  if (lowRetryRedis) {
    const value = await lowRetryRedis.eval<[number], number>(
      INCR_WITH_TTL_SCRIPT,
      [prefixedKey],
      [ttlSeconds]
    )
    const n = Number(value)
    if (!Number.isFinite(n)) throw new Error('Unexpected INCR result')
    return n
  }
  assertStrictMemoryAllowed()
  const entry = readMemoryEntry(prefixedKey)
  const next = (Number(entry?.data) || 0) + 1
  memoryCache.set(prefixedKey, {
    data: next,
    expires: entry ? entry.expires : Date.now() + ttlSeconds * 1000,
  })
  return next
}

/** Numeric GET; 0 when the key is absent. */
export async function strictGetNumber(key: string): Promise<number> {
  const prefixedKey = prefixKey(key)
  if (lowRetryRedis) {
    const value = await lowRetryRedis.get(prefixedKey)
    if (value === null || value === undefined) return 0
    const n = Number(value)
    if (!Number.isFinite(n)) throw new Error('Unexpected counter value')
    return n
  }
  assertStrictMemoryAllowed()
  return Number(readMemoryEntry(prefixedKey)?.data) || 0
}

/** SET NX EX. True when this call created the key. */
export async function strictSetNx(key: string, value: string, ttlSeconds: number): Promise<boolean> {
  const prefixedKey = prefixKey(key)
  if (lowRetryRedis) {
    const result = await lowRetryRedis.set(prefixedKey, value, { nx: true, ex: ttlSeconds })
    return result === 'OK'
  }
  assertStrictMemoryAllowed()
  if (readMemoryEntry(prefixedKey)) return false
  memoryCache.set(prefixedKey, { data: value, expires: Date.now() + ttlSeconds * 1000 })
  return true
}

/** Remaining TTL in milliseconds; negative when the key is absent or has no TTL. */
export async function strictPttl(key: string): Promise<number> {
  const prefixedKey = prefixKey(key)
  if (lowRetryRedis) {
    const ms = Number(await lowRetryRedis.pttl(prefixedKey))
    if (!Number.isFinite(ms)) throw new Error('Unexpected PTTL result')
    return ms
  }
  assertStrictMemoryAllowed()
  const entry = readMemoryEntry(prefixedKey)
  return entry ? entry.expires - Date.now() : -2
}

export async function strictDel(key: string): Promise<void> {
  const prefixedKey = prefixKey(key)
  if (lowRetryRedis) {
    await lowRetryRedis.del(prefixedKey)
    return
  }
  assertStrictMemoryAllowed()
  memoryCache.delete(prefixedKey)
}

export async function setCachedData(key: string, data: any, ttlSeconds: number): Promise<void> {
  const prefixedKey = prefixKey(key)

  if (redis) {
    try {
      await redis.set(prefixedKey, data, { ex: ttlSeconds })
      return
    } catch {}
  }
  // Memory cache fallback
  memoryCache.set(prefixedKey, { data, expires: Date.now() + ttlSeconds * 1000 })
}

/**
 * Clears all cached data - useful for debugging rate limit issues
 */
/**
 * Clear only the in-memory cache (does NOT clear Redis).
 * Prefer clearCacheAll() if you need a cross-instance purge.
 */
export function clearCache(): void {
  // Never purge durable config keys (see DURABLE_KEY_SEGMENT)
  for (const [key] of memoryCache.entries()) {
    if (!key.includes(DURABLE_KEY_SEGMENT)) memoryCache.delete(key)
  }
  console.log('🗑️ In-memory cache cleared')
  if (redis)
    console.warn(
      'ℹ️ Redis cache not cleared here; use clearCacheAll() with a prefix or clear via provider dashboard'
    )
}

/**
 * Clears specific cache keys by pattern - useful for targeted cache clearing
 */
export function clearCacheByPattern(pattern: string): number {
  let clearedCount = 0
  for (const [key] of memoryCache.entries()) {
    if (key.includes(pattern) && !key.includes(DURABLE_KEY_SEGMENT)) {
      memoryCache.delete(key)
      clearedCount++
    }
  }
  console.log(`🗑️ Cleared ${clearedCount} in-memory cache entries matching pattern: ${pattern}`)
  if (redis)
    console.warn(
      'ℹ️ Redis pattern clear not supported here; consider prefixing keys and deleting by prefix via a script'
    )
  return clearedCount
}

/**
 * Best-effort cross-instance purge for Redis using a key prefix.
 * Returns number of Redis keys deleted. Requires Redis to be configured.
 *
 * IMPORTANT: You should namespace all cache keys (e.g., with ENV prefix)
 * so you can safely pass that prefix here without risking unrelated data.
 */
export async function clearCacheAll(prefix?: string): Promise<{ memory: number; redis: number }> {
  // Use current environment prefix if none provided
  const cachePrefix = prefix || getCachePrefix()

  // Always clear local memory first
  const memory = clearCacheByPattern(cachePrefix)

  let deleted = 0
  if (!redis) {
    console.warn('ℹ️ Redis not configured; only in-memory cache was cleared')
    return { memory, redis: deleted }
  }
  if (!cachePrefix) {
    console.warn(
      '⚠️ Refusing to clear Redis without a prefix. Pass a safe namespace like "dev:" or "prod:"'
    )
    return { memory, redis: deleted }
  }
  try {
    // Iterate SCAN with MATCH prefix*
    let cursor: number | string = 0
    const match = `${cachePrefix}*`
    do {
      const [next, keys] = (await (redis as any).scan(cursor, { match, count: 100 })) as [
        number | string,
        string[],
      ]
      cursor = next
      // Never purge durable config keys (see DURABLE_KEY_SEGMENT)
      const deletable = (keys || []).filter((key) => !key.includes(DURABLE_KEY_SEGMENT))
      if (deletable.length) {
        // Upstash DEL supports variadic arguments
        await (redis as any).del(...deletable)
        deleted += deletable.length
      }
    } while (String(cursor) !== '0')
    console.log(`🗑️ Cleared ${deleted} Redis keys with prefix: ${cachePrefix}`)
  } catch (e) {
    console.error('❌ Failed to clear Redis keys by prefix:', e)
  }
  return { memory, redis: deleted }
}
