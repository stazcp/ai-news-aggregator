// Store selection in the cache module: Postgres (pgStore) when a DB URL is
// set, a thrown error on Vercel without one, per-instance memory otherwise.
const mockPg = {
  incrementCounter: jest.fn(),
  readCounter: jest.fn(),
  acquireLock: jest.fn(),
  lockTtlMs: jest.fn(),
  releaseLock: jest.fn(),
  readSummary: jest.fn(),
  writeSummary: jest.fn(),
  writeSummaryIfAbsent: jest.fn(),
  deleteSummariesByPrefix: jest.fn(),
  readSetting: jest.fn(),
  writeSetting: jest.fn(),
}

jest.mock('../pgStore', () => mockPg)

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

const DB = { DATABASE_URL: 'postgres://user@db.invalid/test', CACHE_PREFIX: 'test:' }

describe('cache module store selection', () => {
  const envBackup = { ...process.env }

  beforeEach(() => {
    Object.values(mockPg).forEach((fn) => fn.mockReset())
    delete process.env.DATABASE_URL
    delete process.env.POSTGRES_URL
    delete process.env.VERCEL
    jest.spyOn(console, 'warn').mockImplementation(() => {})
    jest.spyOn(console, 'log').mockImplementation(() => {})
    jest.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    jest.restoreAllMocks()
    process.env = { ...envBackup }
  })

  describe('with a DB URL', () => {
    it('routes strict ops to the store on prefixed keys', async () => {
      const cache = loadCache({ ...DB, VERCEL: '1' })
      mockPg.incrementCounter.mockResolvedValue(3)
      mockPg.readCounter.mockResolvedValue(7)
      mockPg.acquireLock.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
      mockPg.lockTtlMs.mockResolvedValue(4200)
      mockPg.releaseLock.mockResolvedValue(undefined)

      await expect(cache.strictIncrWithTtl('durable:summarize:x', 120)).resolves.toBe(3)
      expect(mockPg.incrementCounter).toHaveBeenCalledWith('test:durable:summarize:x', 120)
      await expect(cache.strictGetNumber('c')).resolves.toBe(7)
      expect(mockPg.readCounter).toHaveBeenCalledWith('test:c')
      await expect(cache.strictSetNx('lock', '1', 60)).resolves.toBe(true)
      await expect(cache.strictSetNx('lock', '1', 60)).resolves.toBe(false)
      expect(mockPg.acquireLock).toHaveBeenCalledWith('test:lock', 60)
      await expect(cache.strictPttl('lock')).resolves.toBe(4200)
      await cache.strictDel('lock')
      expect(mockPg.releaseLock).toHaveBeenCalledWith('test:lock')
    })

    it('accepts POSTGRES_URL as the DB URL', async () => {
      const cache = loadCache({ POSTGRES_URL: 'postgres://user@db.invalid/test', CACHE_PREFIX: 'p:' })
      mockPg.incrementCounter.mockResolvedValue(1)
      await cache.strictIncrWithTtl('k', 60)
      expect(mockPg.incrementCounter).toHaveBeenCalledWith('p:k', 60)
    })

    it('prefixes keys per environment', async () => {
      mockPg.incrementCounter.mockResolvedValue(1)
      const preview = loadCache({
        DATABASE_URL: DB.DATABASE_URL,
        CACHE_PREFIX: undefined,
        VERCEL_ENV: 'preview',
        VERCEL_GIT_COMMIT_REF: 'feat/x',
      })
      await preview.strictIncrWithTtl('durable:summarize:budget:d:1', 60)
      expect(mockPg.incrementCounter).toHaveBeenCalledWith(
        'staging-feat-x:durable:summarize:budget:d:1',
        60
      )
    })

    it.each([
      ['a network error', new Error('fetch failed')],
      ['an abort', Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })],
      [
        'a missing table',
        Object.assign(new Error('relation "kv_counters" does not exist'), { code: '42P01' }),
      ],
    ])('rethrows %s from every strict, durable and summary-read op', async (_n, err) => {
      for (const VERCEL of ['1', undefined]) {
        const cache = loadCache({ ...DB, VERCEL })
        Object.values(mockPg).forEach((fn) => fn.mockReset().mockRejectedValue(err))
        await expect(cache.strictIncrWithTtl('k', 60)).rejects.toBe(err)
        await expect(cache.strictGetNumber('k')).rejects.toBe(err)
        await expect(cache.strictSetNx('k', '1', 60)).rejects.toBe(err)
        await expect(cache.strictPttl('k')).rejects.toBe(err)
        await expect(cache.strictDel('k')).rejects.toBe(err)
        await expect(cache.getDurableData('durable:x')).rejects.toBe(err)
        await expect(cache.setDurableData('durable:x', ['a'], 60)).rejects.toBe(err)
        await expect(cache.getCachedSummary('Summary-v3-cluster-a:1')).rejects.toBe(err)
      }
    })

    it('never falls back to memory after a store error', async () => {
      const cache = loadCache({ ...DB, VERCEL: undefined })
      mockPg.incrementCounter.mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce(1)
      await expect(cache.strictIncrWithTtl('k', 60)).rejects.toThrow('down')
      // A memory write would have made this 2
      await expect(cache.strictIncrWithTtl('k', 60)).resolves.toBe(1)

      mockPg.writeSetting.mockRejectedValueOnce(new Error('down'))
      await expect(cache.setDurableData('durable:x', ['a'], 60)).rejects.toThrow('down')
      mockPg.readSetting.mockResolvedValueOnce(null)
      await expect(cache.getDurableData('durable:x')).resolves.toBeNull()

      mockPg.writeSummary.mockRejectedValueOnce(new Error('down'))
      await cache.setCachedSummary('s', 'text', 60)
      mockPg.readSummary.mockResolvedValueOnce(null)
      await expect(cache.getCachedSummary('s')).resolves.toBeNull()
    })

    it('stores settings without expiry and reads them back from the store', async () => {
      const cache = loadCache(DB)
      await cache.setDurableData('durable:youtube:selected-channels', [{ id: 'c' }], 31536000)
      expect(mockPg.writeSetting).toHaveBeenCalledWith('test:durable:youtube:selected-channels', [
        { id: 'c' },
      ])
      mockPg.readSetting.mockResolvedValue([{ id: 'c' }])
      await expect(cache.getDurableData('durable:youtube:selected-channels')).resolves.toEqual([
        { id: 'c' },
      ])
    })

    it('summary writes never throw and seeds use the if-absent statement', async () => {
      const cache = loadCache(DB)
      mockPg.writeSummary.mockRejectedValue(new Error('down'))
      mockPg.writeSummaryIfAbsent.mockRejectedValue(new Error('down'))
      await expect(cache.setCachedSummary('a', 'text', 60)).resolves.toBeUndefined()
      await expect(cache.setCachedSummaryIfAbsent('b', 'text', 60)).resolves.toBeUndefined()
      expect(mockPg.writeSummary).toHaveBeenCalledWith('test:a', 'text', 60)
      expect(mockPg.writeSummaryIfAbsent).toHaveBeenCalledWith('test:b', 'text', 60)
    })

    it('generic get/set never call the store', async () => {
      const cache = loadCache({ ...DB, VERCEL: '1' })
      await cache.setCachedData('k', { a: 1 }, 60)
      await expect(cache.getCachedData('k')).resolves.toEqual({ a: 1 })
      await expect(cache.getCachedData('missing')).resolves.toBeNull()
      Object.values(mockPg).forEach((fn) => expect(fn).not.toHaveBeenCalled())
    })

    it('clearCacheAll deletes shared summaries by prefix only', async () => {
      const cache = loadCache(DB)
      mockPg.deleteSummariesByPrefix.mockResolvedValue(4)
      await cache.setCachedData('x', 1, 60)
      await expect(cache.clearCacheAll()).resolves.toEqual({ memory: 1, shared: 4 })
      expect(mockPg.deleteSummariesByPrefix).toHaveBeenCalledWith('test:')
      expect(mockPg.releaseLock).not.toHaveBeenCalled()
      expect(mockPg.writeSetting).not.toHaveBeenCalled()

      mockPg.deleteSummariesByPrefix.mockRejectedValue(new Error('down'))
      await expect(cache.clearCacheAll()).resolves.toEqual({ memory: 0, shared: 0 })
    })
  })

  describe('on Vercel without a DB URL', () => {
    it('every strict, durable and summary-read op throws', async () => {
      const cache = loadCache({ VERCEL: '1' })
      await expect(cache.strictIncrWithTtl('k', 60)).rejects.toThrow('not configured')
      await expect(cache.strictGetNumber('k')).rejects.toThrow('not configured')
      await expect(cache.strictSetNx('k', '1', 60)).rejects.toThrow('not configured')
      await expect(cache.strictPttl('k')).rejects.toThrow('not configured')
      await expect(cache.strictDel('k')).rejects.toThrow('not configured')
      await expect(cache.getDurableData('durable:x')).rejects.toThrow('not configured')
      await expect(cache.setDurableData('durable:x', ['a'], 60)).rejects.toThrow('not configured')
      await cache.setCachedSummary('s', 'text', 60)
      await expect(cache.getCachedSummary('s')).rejects.toThrow('not configured')
      Object.values(mockPg).forEach((fn) => expect(fn).not.toHaveBeenCalled())
    })
  })

  describe('off Vercel without a DB URL', () => {
    it('keeps memory semantics for counters and locks', async () => {
      const cache = loadCache({ CACHE_PREFIX: 'test:' })
      await expect(cache.strictIncrWithTtl('k', 60)).resolves.toBe(1)
      await expect(cache.strictIncrWithTtl('k', 1)).resolves.toBe(2)
      await expect(cache.strictGetNumber('k')).resolves.toBe(2)
      await expect(cache.strictGetNumber('absent')).resolves.toBe(0)
      await expect(cache.strictSetNx('lock', '1', 60)).resolves.toBe(true)
      await expect(cache.strictSetNx('lock', '1', 60)).resolves.toBe(false)
      expect(await cache.strictPttl('lock')).toBeGreaterThan(59_000)
      await expect(cache.strictPttl('none')).resolves.toBe(-2)
      await cache.strictDel('lock')
      await expect(cache.strictSetNx('lock', '1', 60)).resolves.toBe(true)
      Object.values(mockPg).forEach((fn) => expect(fn).not.toHaveBeenCalled())
    })

    it('sets the TTL on the first increment only', async () => {
      const cache = loadCache({})
      const t0 = Date.now()
      const now = jest.spyOn(Date, 'now').mockReturnValue(t0)
      await cache.strictIncrWithTtl('k', 10)
      now.mockReturnValue(t0 + 9_000)
      await expect(cache.strictIncrWithTtl('k', 10)).resolves.toBe(2)
      now.mockReturnValue(t0 + 10_001)
      await expect(cache.strictIncrWithTtl('k', 10)).resolves.toBe(1)
    })

    it('stores settings and summaries in memory', async () => {
      const cache = loadCache({})
      await cache.setDurableData('durable:x', ['a'], 60)
      await expect(cache.getDurableData('durable:x')).resolves.toEqual(['a'])
      await cache.setCachedSummary('s', 'first', 60)
      await cache.setCachedSummaryIfAbsent('s', 'second', 60)
      await expect(cache.getCachedSummary('s')).resolves.toBe('first')
    })

    it('keeps counters, locks and settings through every cache clear', async () => {
      const cache = loadCache({ CACHE_PREFIX: 'test:' })
      await cache.strictIncrWithTtl('durable:summarize:c', 60)
      await cache.strictSetNx('durable:summarize:lock:x', '1', 60)
      await cache.setDurableData('durable:x', ['a'], 60)
      await cache.setCachedSummary('s', 'text', 60)
      await cache.setCachedData('g', 'v', 60)

      cache.clearCache()
      cache.clearCacheByPattern('durable')
      await cache.clearCacheAll()

      await expect(cache.strictGetNumber('durable:summarize:c')).resolves.toBe(1)
      await expect(cache.strictSetNx('durable:summarize:lock:x', '1', 60)).resolves.toBe(false)
      await expect(cache.getDurableData('durable:x')).resolves.toEqual(['a'])
      await expect(cache.getCachedSummary('s')).resolves.toBeNull()
      await expect(cache.getCachedData('g')).resolves.toBeNull()
    })
  })

  describe('generic memory cache bounds', () => {
    it('evicts the oldest entries beyond the cap', async () => {
      const cache = loadCache({ CACHE_PREFIX: 'test:' })
      const max = cache.MEMORY_CACHE_MAX_ENTRIES
      for (let i = 0; i < max + 5; i++) await cache.setCachedData(`k${i}`, i, 60)
      for (let i = 0; i < 5; i++) await expect(cache.getCachedData(`k${i}`)).resolves.toBeNull()
      await expect(cache.getCachedData(`k${max + 4}`)).resolves.toBe(max + 4)
      await expect(cache.clearCacheAll()).resolves.toEqual({ memory: max, shared: 0 })
    })

    it('never evicts the homepage snapshot keys by count', async () => {
      const cache = loadCache({ CACHE_PREFIX: 'test:' })
      await cache.setCachedData('homepage-db-last-good', { snapshot: 1 }, 86400)
      await cache.setCachedData('homepage-db-result', { memo: 1 }, 300)
      for (let i = 0; i < cache.MEMORY_CACHE_MAX_ENTRIES + 50; i++) {
        await cache.setCachedData(`news=x-${i}`, i, 60)
      }
      await expect(cache.getCachedData('homepage-db-last-good')).resolves.toEqual({ snapshot: 1 })
      await expect(cache.getCachedData('homepage-db-result')).resolves.toEqual({ memo: 1 })
      await expect(cache.getCachedData('news=x-0')).resolves.toBeNull()
      // The last-good copy survives the purge (see the next test)
      await expect(cache.clearCacheAll()).resolves.toEqual({
        memory: cache.MEMORY_CACHE_MAX_ENTRIES - 1,
        shared: 0,
      })
    })

    it('no purge removes the homepage last-good copy, so a clear during an outage cannot blank the page', async () => {
      const cache = loadCache({ CACHE_PREFIX: 'test:' })
      const fill = async () => {
        await cache.setCachedData('homepage-db-last-good', { snapshot: 1 }, 86400)
        await cache.setCachedData('homepage-db-last-good-written', '1', 3600)
        await cache.setCachedData('homepage-db-result', { memo: 1 }, 300)
      }
      for (const purge of [
        () => cache.clearCache(),
        () => cache.clearCacheByPattern('homepage'),
        () => cache.clearCacheAll(),
      ]) {
        await fill()
        await purge()
        await expect(cache.getCachedData('homepage-db-last-good')).resolves.toEqual({ snapshot: 1 })
        // The memo and the refresh marker go, so the next good read refreshes the copy
        await expect(cache.getCachedData('homepage-db-result')).resolves.toBeNull()
        await expect(cache.getCachedData('homepage-db-last-good-written')).resolves.toBeNull()
      }
    })

    it('still expires exempt keys by TTL', async () => {
      const cache = loadCache({ CACHE_PREFIX: 'test:' })
      const t0 = Date.now()
      const now = jest.spyOn(Date, 'now').mockReturnValue(t0)
      await cache.setCachedData('homepage-db-last-good', 1, 10)
      now.mockReturnValue(t0 + 11_000)
      await expect(cache.getCachedData('homepage-db-last-good')).resolves.toBeNull()
    })

    it('drops expired entries on write', async () => {
      const cache = loadCache({ CACHE_PREFIX: 'test:' })
      const t0 = Date.now()
      const now = jest.spyOn(Date, 'now').mockReturnValue(t0)
      await cache.setCachedData('short', 1, 1)
      await cache.setCachedData('long', 2, 600)
      now.mockReturnValue(t0 + 2_000)
      await cache.setCachedData('next', 3, 600)
      // 'short' is gone from the map, not only hidden on read
      await expect(cache.clearCacheAll()).resolves.toEqual({ memory: 2, shared: 0 })
    })
  })
})
