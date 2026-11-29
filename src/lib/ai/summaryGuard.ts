// Limits for live summary generation in /api/summarize: per-client windows, a
// per-key single-flight lock and a global generation budget. All counters use
// the strict cache primitives, which throw instead of failing open.
import { createHash } from 'crypto'
import { isIP } from 'net'
import {
  DURABLE_KEY_SEGMENT,
  strictDel,
  strictGetNumber,
  strictIncrWithTtl,
  strictPttl,
  strictSetNx,
} from '@/lib/cache'

export const SHARED_CLIENT_KEY = 'shared'
export const LOCK_TTL_SECONDS = 60
/** Longest Retry-After given to a lock loser, so the client's one auto-retry applies. */
export const LOCK_RETRY_AFTER_MAX_SECONDS = 5
/** Override ceiling per limit, as a multiple of its default. */
const LIMIT_OVERRIDE_CEILING_FACTOR = 10

// Counters and locks live in their own tables (kv_counters, kv_locks), which
// no cache clear touches.
const GUARD_KEY_PREFIX = `${DURABLE_KEY_SEGMENT}summarize:`

const TEN_MINUTES_MS = 10 * 60 * 1000
const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS

export const SUMMARIZE_LIMIT_DEFAULTS = {
  ipPer10Min: 30,
  ipPerDay: 120,
  budgetPerHour: 40,
  budgetPerDay: 300,
}

export interface SummarizeLimits {
  ipPer10Min: number
  ipPerDay: number
  budgetPerHour: number
  budgetPerDay: number
}

/**
 * An override applies only when it is a whole number >= 1; it is capped at
 * 10x the default. Anything else uses the default.
 */
function readLimit(name: string, fallback: number): number {
  const raw = (process.env[name] || '').trim()
  if (!/^\d+$/.test(raw)) return fallback
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < 1) return fallback
  return Math.min(value, fallback * LIMIT_OVERRIDE_CEILING_FACTOR)
}

/** Read per call so env overrides apply without reloading this module. */
export function getSummarizeLimits(): SummarizeLimits {
  return {
    ipPer10Min: readLimit('SUMMARIZE_IP_LIMIT_10MIN', SUMMARIZE_LIMIT_DEFAULTS.ipPer10Min),
    ipPerDay: readLimit('SUMMARIZE_IP_LIMIT_DAY', SUMMARIZE_LIMIT_DEFAULTS.ipPerDay),
    budgetPerHour: readLimit('SUMMARIZE_BUDGET_HOUR', SUMMARIZE_LIMIT_DEFAULTS.budgetPerHour),
    budgetPerDay: readLimit('SUMMARIZE_BUDGET_DAY', SUMMARIZE_LIMIT_DEFAULTS.budgetPerDay),
  }
}

export type GateResult = { ok: true } | { ok: false; retryAfter: number }

const pass: GateResult = { ok: true }

function secondsUntil(endMs: number, now: number): number {
  return Math.max(1, Math.ceil((endMs - now) / 1000))
}

/** Counter rows outlive their window by this much, then the sweep removes them. */
const COUNTER_TTL_GRACE_SECONDS = 5 * 60

/** TTL for a counter whose window ends at `endMs`. */
const counterTtl = (endMs: number, now: number) =>
  secondsUntil(endMs, now) + COUNTER_TTL_GRACE_SECONDS

function utcStamp(now: number, withHour: boolean): string {
  const iso = new Date(now).toISOString() // YYYY-MM-DDTHH:...
  const day = iso.slice(0, 10).replace(/-/g, '')
  return withHour ? `${day}${iso.slice(11, 13)}` : day
}

const nextHour = (now: number) => (Math.floor(now / HOUR_MS) + 1) * HOUR_MS
const nextUtcDay = (now: number) => (Math.floor(now / DAY_MS) + 1) * DAY_MS

// ---- Client key ----

function expandIpv6(ip: string): string[] | null {
  let s = ip.toLowerCase()
  const v4 = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s)
  if (v4) {
    const p = v4.slice(1).map(Number)
    s = `${s.slice(0, v4.index)}${((p[0] << 8) | p[1]).toString(16)}:${((p[2] << 8) | p[3]).toString(16)}`
  }
  const parts = s.split('::')
  if (parts.length > 2) return null
  const head = parts[0] ? parts[0].split(':') : []
  const tail = parts.length === 2 && parts[1] ? parts[1].split(':') : []
  const fill = parts.length === 2 ? 8 - head.length - tail.length : 0
  if (fill < 0) return null
  const groups = [...head, ...Array(fill).fill('0'), ...tail]
  if (groups.length !== 8) return null
  return groups.map((g) => parseInt(g, 16).toString(16))
}

/**
 * The bucket an address counts against: the full address for IPv4 (including
 * IPv4-mapped IPv6), the /64 prefix for IPv6. Null when not an IP address.
 */
export function ipBucket(raw: string): string | null {
  let ip = raw.trim()
  const zone = ip.indexOf('%')
  if (zone >= 0) ip = ip.slice(0, zone)
  const version = isIP(ip)
  if (version === 4) return `v4:${ip}`
  if (version !== 6) return null
  const groups = expandIpv6(ip)
  if (!groups) return null
  // ::ffff:a.b.c.d is an IPv4 client
  if (groups.slice(0, 5).every((g) => g === '0') && groups[5] === 'ffff') {
    const a = parseInt(groups[6], 16)
    const b = parseInt(groups[7], 16)
    return `v4:${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`
  }
  return `v6:${groups.slice(0, 4).join(':')}`
}

/**
 * Hashed per-client key from x-real-ip (set by the Vercel edge). Outside
 * Vercel, or without a parseable header, every request shares one bucket.
 */
export function getClientKey(headers: Headers): string {
  if (!process.env.VERCEL) return SHARED_CLIENT_KEY
  const bucket = ipBucket(headers.get('x-real-ip') || '')
  if (!bucket) return SHARED_CLIENT_KEY
  return createHash('sha256').update(bucket).digest('hex').slice(0, 32)
}

// ---- Per-client window ----

/** Charges one request to the client's 10-minute and UTC-day windows. */
export async function checkClientLimit(clientKey: string, now = Date.now()): Promise<GateResult> {
  const limits = getSummarizeLimits()
  const slot = Math.floor(now / TEN_MINUTES_MS)
  const shortCount = await strictIncrWithTtl(
    `${GUARD_KEY_PREFIX}ip:${clientKey}:m:${slot}`,
    counterTtl((slot + 1) * TEN_MINUTES_MS, now)
  )
  if (shortCount > limits.ipPer10Min) {
    return { ok: false, retryAfter: secondsUntil((slot + 1) * TEN_MINUTES_MS, now) }
  }
  const dayCount = await strictIncrWithTtl(
    `${GUARD_KEY_PREFIX}ip:${clientKey}:d:${utcStamp(now, false)}`,
    counterTtl(nextUtcDay(now), now)
  )
  if (dayCount > limits.ipPerDay) {
    return { ok: false, retryAfter: secondsUntil(nextUtcDay(now), now) }
  }
  return pass
}

// ---- Single-flight lock ----

const lockKey = (cacheKey: string) => `${GUARD_KEY_PREFIX}lock:${cacheKey}`

/**
 * SET NX EX 60 on the cache key. The lock is not released after a generation,
 * so it also holds back repeats of a failed one for its TTL.
 */
export async function acquireGenerationLock(cacheKey: string): Promise<GateResult> {
  if (await strictSetNx(lockKey(cacheKey), '1', LOCK_TTL_SECONDS)) return pass
  const remainingSeconds = Math.ceil((await strictPttl(lockKey(cacheKey))) / 1000)
  return {
    ok: false,
    retryAfter: Math.max(1, Math.min(remainingSeconds, LOCK_RETRY_AFTER_MAX_SECONDS)),
  }
}

export async function releaseGenerationLock(cacheKey: string): Promise<void> {
  await strictDel(lockKey(cacheKey))
}

// ---- Global budget ----

const budgetHourKey = (now: number) => `${GUARD_KEY_PREFIX}budget:h:${utcStamp(now, true)}`
const budgetDayKey = (now: number) => `${GUARD_KEY_PREFIX}budget:d:${utcStamp(now, false)}`

/** Read-only check; fails when the hour or day budget is already used up. */
export async function peekBudget(now = Date.now()): Promise<GateResult> {
  const limits = getSummarizeLimits()
  const [hour, day] = await Promise.all([
    strictGetNumber(budgetHourKey(now)),
    strictGetNumber(budgetDayKey(now)),
  ])
  if (day >= limits.budgetPerDay) return { ok: false, retryAfter: secondsUntil(nextUtcDay(now), now) }
  if (hour >= limits.budgetPerHour) return { ok: false, retryAfter: secondsUntil(nextHour(now), now) }
  return pass
}

/** Counts one generation against the hour, then the day budget. Never refunded. */
export async function consumeBudget(now = Date.now()): Promise<GateResult> {
  const limits = getSummarizeLimits()
  const hour = await strictIncrWithTtl(budgetHourKey(now), counterTtl(nextHour(now), now))
  if (hour > limits.budgetPerHour) {
    return { ok: false, retryAfter: secondsUntil(nextHour(now), now) }
  }
  const day = await strictIncrWithTtl(budgetDayKey(now), counterTtl(nextUtcDay(now), now))
  if (day > limits.budgetPerDay) {
    return { ok: false, retryAfter: secondsUntil(nextUtcDay(now), now) }
  }
  return pass
}
