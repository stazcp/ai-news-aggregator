// Strict cache primitives: errors surface instead of degrading to memory.
// The low-retry client (retry config passed) and the default client are
// separate fakes, so the tests can tell which one a call used.
const mockRedis = {
  eval: jest.fn(),
  get: jest.fn(),
  set: jest.fn(),
  pttl: jest.fn(),
  del: jest.fn(),
}
const mockDefaultRedis = { get: jest.fn(), set: jest.fn() }

jest.mock('@upstash/redis', () => ({
  Redis: {
    fromEnv: jest.fn((config?: { retry?: unknown }) => (config?.retry ? mockRedis : mockDefaultRedis)),
  },
}))

import { Redis } from '@upstash/redis'

type CacheModule = typeof import('../index')

function loadCache(env: Record<string, string | undefined>): CacheModule {
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  let mod: CacheModule | undefined
  jest.isolateModules(() => {
    mod = require('../index')
  })
  return mod!
}

describe('strict cache primitives', () => {
  const envBackup = { ...process.env }

  beforeEach(() => {
    Object.values(mockRedis).forEach((fn) => fn.mockReset())
    Object.values(mockDefaultRedis).forEach((fn) => fn.mockReset())
    jest.spyOn(console, 'warn').mockImplementation(() => {})
    jest.spyOn(console, 'log').mockImplementation(() => {})
  })

  afterEach(() => {
    jest.restoreAllMocks()
    process.env = { ...envBackup }
  })

  describe('with Redis configured', () => {
    const env = {
      CACHE_DISABLE_REDIS: 'false',
      CACHE_PREFIX: 'test:',
      VERCEL: '1',
      UPSTASH_REDIS_REST_URL: 'https://redis.invalid',
      UPSTASH_REDIS_REST_TOKEN: 'test-token',
    }

    it('runs strict ops and the low-retry read on a client with one retry', async () => {
      const cache = loadCache(env)
      expect(Redis.fromEnv).toHaveBeenCalledWith({ retry: { retries: 1 } })
      mockRedis.get.mockResolvedValue('hit')
      await expect(cache.getCachedDataLowRetry('k')).resolves.toBe('hit')
      expect(mockRedis.get).toHaveBeenCalledWith('test:k')
      expect(mockDefaultRedis.get).not.toHaveBeenCalled()
      mockRedis.get.mockRejectedValue(new Error('down'))
      await expect(cache.getCachedDataLowRetry('k')).resolves.toBeNull()
    })

    it('increments and sets the TTL in one script call on the prefixed key', async () => {
      const cache = loadCache(env)
      mockRedis.eval.mockResolvedValue(3)
      await expect(cache.strictIncrWithTtl('summarize:x', 120)).resolves.toBe(3)
      expect(mockRedis.eval).toHaveBeenCalledTimes(1)
      const [script, keys, args] = mockRedis.eval.mock.calls[0]
      expect(script).toMatch(/INCR/)
      expect(script).toMatch(/EXPIRE/)
      expect(keys).toEqual(['test:summarize:x'])
      expect(args).toEqual([120])
    })

    it('prefixes counter keys per environment', async () => {
      mockRedis.eval.mockResolvedValue(1)
      const preview = loadCache({
        ...env,
        CACHE_PREFIX: undefined,
        VERCEL_ENV: 'preview',
        VERCEL_GIT_COMMIT_REF: 'feat/x',
      })
      await preview.strictIncrWithTtl('durable:summarize:budget:d:1', 60)
      expect(mockRedis.eval.mock.calls[0][1]).toEqual(['staging-feat-x:durable:summarize:budget:d:1'])
    })

    it('throws on Redis errors instead of falling back to memory', async () => {
      const cache = loadCache(env)
      mockRedis.eval.mockRejectedValue(new Error('down'))
      mockRedis.get.mockRejectedValue(new Error('down'))
      mockRedis.set.mockRejectedValue(new Error('down'))
      mockRedis.pttl.mockRejectedValue(new Error('down'))
      mockRedis.del.mockRejectedValue(new Error('down'))
      await expect(cache.strictIncrWithTtl('k', 60)).rejects.toThrow('down')
      await expect(cache.strictGetNumber('k')).rejects.toThrow('down')
      await expect(cache.strictSetNx('k', '1', 60)).rejects.toThrow('down')
      await expect(cache.strictPttl('k')).rejects.toThrow('down')
      await expect(cache.strictDel('k')).rejects.toThrow('down')
    })

    it('maps SET NX replies and numeric reads', async () => {
      const cache = loadCache(env)
      mockRedis.set.mockResolvedValueOnce('OK').mockResolvedValueOnce(null)
      await expect(cache.strictSetNx('lock', '1', 60)).resolves.toBe(true)
      await expect(cache.strictSetNx('lock', '1', 60)).resolves.toBe(false)
      expect(mockRedis.set).toHaveBeenCalledWith('test:lock', '1', { nx: true, ex: 60 })
      mockRedis.get.mockResolvedValueOnce(null).mockResolvedValueOnce(7).mockResolvedValueOnce('x')
      await expect(cache.strictGetNumber('c')).resolves.toBe(0)
      await expect(cache.strictGetNumber('c')).resolves.toBe(7)
      await expect(cache.strictGetNumber('c')).rejects.toThrow()
    })
  })

  describe('without Redis env vars', () => {
    const noEnv = {
      CACHE_DISABLE_REDIS: 'false',
      UPSTASH_REDIS_REST_URL: undefined,
      UPSTASH_REDIS_REST_TOKEN: undefined,
      KV_REST_API_URL: undefined,
      KV_REST_API_TOKEN: undefined,
    }

    it('creates no client and uses memory outside Vercel', async () => {
      ;(Redis.fromEnv as jest.Mock).mockClear()
      const cache = loadCache({ ...noEnv, VERCEL: undefined })
      expect(Redis.fromEnv).not.toHaveBeenCalled()
      await expect(cache.strictIncrWithTtl('k', 60)).resolves.toBe(1)
      await expect(cache.strictSetNx('lock', '1', 60)).resolves.toBe(true)
    })

    it('durable reads and writes throw on Vercel and use memory elsewhere', async () => {
      const onVercel = loadCache({ ...noEnv, VERCEL: '1' })
      await expect(onVercel.setDurableData('durable:x', ['a'], 60)).rejects.toThrow()
      await expect(onVercel.getDurableData('durable:x')).rejects.toThrow()

      const local = loadCache({ ...noEnv, VERCEL: undefined })
      await local.setDurableData('durable:x', ['a'], 60)
      await expect(local.getDurableData('durable:x')).resolves.toEqual(['a'])
    })

    it('creates no client when only the URL is set, and fails closed on Vercel', async () => {
      ;(Redis.fromEnv as jest.Mock).mockClear()
      const cache = loadCache({ ...noEnv, KV_REST_API_URL: 'https://redis.invalid', VERCEL: '1' })
      expect(Redis.fromEnv).not.toHaveBeenCalled()
      await expect(cache.strictIncrWithTtl('k', 60)).rejects.toThrow()
      await expect(cache.strictGetNumber('k')).rejects.toThrow()
    })
  })

  describe('without Redis', () => {
    it('throws on Vercel', async () => {
      const cache = loadCache({ CACHE_DISABLE_REDIS: 'true', VERCEL: '1' })
      await expect(cache.strictIncrWithTtl('k', 60)).rejects.toThrow()
      await expect(cache.strictSetNx('k', '1', 60)).rejects.toThrow()
      await expect(cache.strictGetNumber('k')).rejects.toThrow()
    })

    it('uses per-instance memory outside Vercel', async () => {
      const cache = loadCache({ CACHE_DISABLE_REDIS: 'true', VERCEL: undefined })
      await expect(cache.strictIncrWithTtl('k', 60)).resolves.toBe(1)
      await expect(cache.strictIncrWithTtl('k', 60)).resolves.toBe(2)
      await expect(cache.strictGetNumber('k')).resolves.toBe(2)
      await expect(cache.strictSetNx('lock', '1', 60)).resolves.toBe(true)
      await expect(cache.strictSetNx('lock', '1', 60)).resolves.toBe(false)
      expect(await cache.strictPttl('lock')).toBeGreaterThan(59_000)
      await cache.strictDel('lock')
      await expect(cache.strictSetNx('lock', '1', 60)).resolves.toBe(true)
      expect(mockRedis.eval).not.toHaveBeenCalled()
    })

    it('keeps durable-segment counters through clearCacheAll', async () => {
      const cache = loadCache({ CACHE_DISABLE_REDIS: 'true', VERCEL: undefined, CACHE_PREFIX: 'test:' })
      await cache.strictIncrWithTtl(`${cache.DURABLE_KEY_SEGMENT}summarize:c`, 60)
      await cache.strictIncrWithTtl('summarize:plain', 60)
      await cache.clearCacheAll()
      await expect(cache.strictGetNumber(`${cache.DURABLE_KEY_SEGMENT}summarize:c`)).resolves.toBe(1)
      await expect(cache.strictGetNumber('summarize:plain')).resolves.toBe(0)
    })
  })
})
