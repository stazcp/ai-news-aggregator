const mockStore = new Map<string, { value: any; expiresAt: number }>()

jest.mock('@/lib/cache', () => {
  const live = (key: string) => {
    const entry = mockStore.get(key)
    if (!entry || entry.expiresAt <= Date.now()) return undefined
    return entry
  }
  return {
    DURABLE_KEY_SEGMENT: 'durable:',
    strictIncrWithTtl: jest.fn(async (key: string, ttl: number) => {
      const entry = live(key)
      const next = (Number(entry?.value) || 0) + 1
      mockStore.set(key, { value: next, expiresAt: entry?.expiresAt ?? Date.now() + ttl * 1000 })
      return next
    }),
    strictGetNumber: jest.fn(async (key: string) => Number(live(key)?.value) || 0),
    strictSetNx: jest.fn(async (key: string, value: string, ttl: number) => {
      if (live(key)) return false
      mockStore.set(key, { value, expiresAt: Date.now() + ttl * 1000 })
      return true
    }),
    strictPttl: jest.fn(async (key: string) => {
      const entry = live(key)
      return entry ? entry.expiresAt - Date.now() : -2
    }),
    strictDel: jest.fn(async (key: string) => {
      mockStore.delete(key)
    }),
  }
})

import {
  SHARED_CLIENT_KEY,
  SUMMARIZE_LIMIT_DEFAULTS,
  acquireGenerationLock,
  checkClientLimit,
  consumeBudget,
  getClientKey,
  getSummarizeLimits,
  ipBucket,
  peekBudget,
  releaseGenerationLock,
} from '../summaryGuard'

const T0 = Date.UTC(2026, 10, 28, 12, 0, 0)
let now = T0

describe('summaryGuard', () => {
  const envBackup = { ...process.env }

  beforeEach(() => {
    mockStore.clear()
    now = T0
    jest.spyOn(Date, 'now').mockImplementation(() => now)
    delete process.env.VERCEL
    delete process.env.SUMMARIZE_IP_LIMIT_10MIN
    delete process.env.SUMMARIZE_IP_LIMIT_DAY
    delete process.env.SUMMARIZE_BUDGET_HOUR
    delete process.env.SUMMARIZE_BUDGET_DAY
  })

  afterEach(() => {
    jest.restoreAllMocks()
    process.env = { ...envBackup }
  })

  describe('getSummarizeLimits', () => {
    it('uses the defaults when nothing is set', () => {
      expect(getSummarizeLimits()).toEqual(SUMMARIZE_LIMIT_DEFAULTS)
    })

    it.each(['0', '-5', '1.5', '1e3', 'abc', '', ' ', '0x10', '+3'])(
      'ignores the override %p',
      (value) => {
        process.env.SUMMARIZE_BUDGET_DAY = value
        expect(getSummarizeLimits().budgetPerDay).toBe(SUMMARIZE_LIMIT_DEFAULTS.budgetPerDay)
      }
    )

    it('accepts a whole number and caps it at 10x the default', () => {
      process.env.SUMMARIZE_BUDGET_HOUR = '5'
      process.env.SUMMARIZE_BUDGET_DAY = '999999999'
      process.env.SUMMARIZE_IP_LIMIT_10MIN = '1'
      expect(getSummarizeLimits()).toEqual({
        ...SUMMARIZE_LIMIT_DEFAULTS,
        budgetPerHour: 5,
        budgetPerDay: 3000,
        ipPer10Min: 1,
      })
    })
  })

  it('keeps every guard key under the durable segment', async () => {
    await checkClientLimit('k', now)
    await acquireGenerationLock('key-a')
    await consumeBudget(now)
    expect(mockStore.size).toBe(5)
    for (const key of mockStore.keys()) expect(key.startsWith('durable:summarize:')).toBe(true)
  })

  describe('ipBucket', () => {
    it('keeps a full IPv4 address', () => {
      expect(ipBucket('203.0.113.7')).toBe('v4:203.0.113.7')
    })

    it('buckets IPv6 by /64', () => {
      const a = ipBucket('2001:db8:1:2:aaaa::1')
      const b = ipBucket('2001:0db8:0001:0002:ffff:ffff:ffff:fffe')
      const c = ipBucket('2001:db8:1:3::1')
      expect(a).toBe('v6:2001:db8:1:2')
      expect(b).toBe(a)
      expect(c).not.toBe(a)
      expect(ipBucket('::1')).toBe('v6:0:0:0:0')
    })

    it('treats an IPv4-mapped IPv6 address as IPv4', () => {
      expect(ipBucket('::ffff:203.0.113.7')).toBe('v4:203.0.113.7')
    })

    it('rejects anything that is not an address', () => {
      expect(ipBucket('')).toBeNull()
      expect(ipBucket('unknown')).toBeNull()
      expect(ipBucket('1.2.3.4, 5.6.7.8')).toBeNull()
    })
  })

  describe('getClientKey', () => {
    const headers = (ip?: string) => new Headers(ip ? { 'x-real-ip': ip } : {})

    it('uses one shared bucket outside Vercel', () => {
      expect(getClientKey(headers('203.0.113.7'))).toBe(SHARED_CLIENT_KEY)
    })

    it('uses one shared bucket on Vercel when the header is missing or invalid', () => {
      process.env.VERCEL = '1'
      expect(getClientKey(headers())).toBe(SHARED_CLIENT_KEY)
      expect(getClientKey(headers('garbage'))).toBe(SHARED_CLIENT_KEY)
    })

    it('hashes the bucket on Vercel and ignores x-forwarded-for', () => {
      process.env.VERCEL = '1'
      const key = getClientKey(headers('203.0.113.7'))
      expect(key).toMatch(/^[0-9a-f]{32}$/)
      expect(key).not.toContain('203.0.113.7')
      const spoofed = new Headers({ 'x-real-ip': '203.0.113.7', 'x-forwarded-for': '9.9.9.9' })
      expect(getClientKey(spoofed)).toBe(key)
      expect(getClientKey(headers('2001:db8:1:2::1'))).toBe(getClientKey(headers('2001:db8:1:2::ffff')))
      expect(getClientKey(headers('2001:db8:1:2::1'))).not.toBe(getClientKey(headers('2001:db8:1:3::1')))
    })
  })

  describe('checkClientLimit', () => {
    it('defaults to 30 per 10 minutes', async () => {
      for (let i = 0; i < 30; i++) expect((await checkClientLimit('k', now)).ok).toBe(true)
      expect((await checkClientLimit('k', now)).ok).toBe(false)
    })

    it('rolls over to a fresh 10-minute window', async () => {
      process.env.SUMMARIZE_IP_LIMIT_10MIN = '2'
      now = T0 + 9 * 60_000 + 30_000
      expect((await checkClientLimit('k', now)).ok).toBe(true)
      expect((await checkClientLimit('k', now)).ok).toBe(true)
      expect(await checkClientLimit('k', now)).toEqual({ ok: false, retryAfter: 30 })
      expect((await checkClientLimit('other', now)).ok).toBe(true)
      now = T0 + 10 * 60_000
      expect((await checkClientLimit('k', now)).ok).toBe(true)
    })

    it('enforces the daily cap until the next UTC day', async () => {
      process.env.SUMMARIZE_IP_LIMIT_DAY = '3'
      for (let i = 0; i < 3; i++) {
        now = T0 + i * 11 * 60_000
        expect((await checkClientLimit('k', now)).ok).toBe(true)
      }
      now = T0 + 40 * 60_000
      const blocked = await checkClientLimit('k', now)
      expect(blocked.ok).toBe(false)
      expect(blocked).toEqual({ ok: false, retryAfter: 11 * 3600 + 20 * 60 })
      now = Date.UTC(2026, 10, 29, 0, 0, 1)
      expect((await checkClientLimit('k', now)).ok).toBe(true)
    })
  })

  describe('generation lock', () => {
    it('admits one holder and gives others the remaining TTL, capped at 5s', async () => {
      expect(await acquireGenerationLock('key-a')).toEqual({ ok: true })
      now = T0 + 20_500
      expect(await acquireGenerationLock('key-a')).toEqual({ ok: false, retryAfter: 5 })
      now = T0 + 57_500
      expect(await acquireGenerationLock('key-a')).toEqual({ ok: false, retryAfter: 3 })
      now = T0 + 59_900
      expect(await acquireGenerationLock('key-a')).toEqual({ ok: false, retryAfter: 1 })
      expect(await acquireGenerationLock('key-b')).toEqual({ ok: true })
      now = T0 + 60_000
      expect(await acquireGenerationLock('key-a')).toEqual({ ok: true })
    })

    it('can be released', async () => {
      await acquireGenerationLock('key-a')
      await releaseGenerationLock('key-a')
      expect(await acquireGenerationLock('key-a')).toEqual({ ok: true })
    })
  })

  describe('budget', () => {
    it('counts against the hour, then the day, and the peek never writes', async () => {
      process.env.SUMMARIZE_BUDGET_HOUR = '2'
      expect(await peekBudget(now)).toEqual({ ok: true })
      expect(mockStore.size).toBe(0)
      expect((await consumeBudget(now)).ok).toBe(true)
      expect((await consumeBudget(now)).ok).toBe(true)
      expect(await peekBudget(now)).toEqual({ ok: false, retryAfter: 3600 })
      expect(await consumeBudget(now)).toEqual({ ok: false, retryAfter: 3600 })
      // An hourly overrun does not count against the day
      expect(mockStore.get('durable:summarize:budget:d:20261128')?.value).toBe(2)
      now = T0 + 3_600_000
      expect(await peekBudget(now)).toEqual({ ok: true })
    })

    it('stops for the rest of the UTC day at the daily cap', async () => {
      process.env.SUMMARIZE_BUDGET_DAY = '1'
      expect((await consumeBudget(now)).ok).toBe(true)
      now = T0 + 2 * 3_600_000
      expect(await peekBudget(now)).toEqual({ ok: false, retryAfter: 10 * 3600 })
      expect(await consumeBudget(now)).toEqual({ ok: false, retryAfter: 10 * 3600 })
    })
  })
})
