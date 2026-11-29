// pgStore against a fake sql.query: statement shape, result validation, the
// abort signal and the sweep throttle. Atomicity is only provable against a
// real database (pgStore.integration.test.ts).
const mockQuery = jest.fn()

jest.mock('@/lib/evidence/db', () => ({
  getSql: () => ({ query: mockQuery }),
}))

import * as store from '../pgStore'

const NOW = Date.UTC(2026, 10, 28, 12, 0, 0)
const missingTable = () =>
  Object.assign(new Error('relation "summary_cache" does not exist'), { code: '42P01' })

/** Statements other than the sweep. */
const dataCalls = () => mockQuery.mock.calls.filter(([text]) => !/WITH c AS/.test(text))
const sweepCalls = () => mockQuery.mock.calls.filter(([text]) => /WITH c AS/.test(text))

describe('pgStore', () => {
  beforeEach(() => {
    mockQuery.mockReset()
    store.resetSweepTimer()
    jest.spyOn(Date, 'now').mockReturnValue(NOW)
    jest.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => jest.restoreAllMocks())

  it('passes an abort signal with every statement', async () => {
    mockQuery.mockResolvedValue([])
    await store.readCounter('k')
    await store.readSummary('k')
    await store.readSetting('k')
    await store.releaseLock('k')
    for (const [, , opts] of mockQuery.mock.calls) {
      expect(opts.fetchOptions.signal).toBeInstanceOf(AbortSignal)
    }
  })

  describe('incrementCounter', () => {
    it('is one upsert with RETURNING on the key and TTL', async () => {
      mockQuery.mockResolvedValueOnce([{ count: 4 }]).mockResolvedValue([])
      await expect(store.incrementCounter('prod:k', 900)).resolves.toBe(4)
      const [text, params] = dataCalls()[0]
      expect(dataCalls()).toHaveLength(1)
      expect(text).toMatch(/INSERT INTO kv_counters/)
      expect(text).toMatch(/ON CONFLICT \(key\) DO UPDATE/)
      expect(text).toMatch(/RETURNING count/)
      expect(params).toEqual(['prod:k', 900])
    })

    it.each([
      ['no row', []],
      ['two rows', [{ count: 1 }, { count: 2 }]],
      ['a non-integer', [{ count: 'x' }]],
      ['zero', [{ count: 0 }]],
    ])('throws on %s', async (_n, rows) => {
      mockQuery.mockResolvedValueOnce(rows)
      await expect(store.incrementCounter('k', 60)).rejects.toThrow()
    })

    it('rejects a bad TTL or key before querying', async () => {
      await expect(store.incrementCounter('k', 0)).rejects.toThrow()
      await expect(store.incrementCounter('k', 1.5)).rejects.toThrow()
      await expect(store.incrementCounter('', 60)).rejects.toThrow()
      await expect(store.incrementCounter('k'.repeat(513), 60)).rejects.toThrow()
      expect(mockQuery).not.toHaveBeenCalled()
    })

    it('propagates store errors, including a missing table', async () => {
      mockQuery.mockRejectedValueOnce(missingTable())
      await expect(store.incrementCounter('k', 60)).rejects.toMatchObject({ code: '42P01' })
    })
  })

  describe('readCounter', () => {
    it('returns 0 for no row and the count otherwise', async () => {
      mockQuery.mockResolvedValueOnce([]).mockResolvedValueOnce([{ count: 12 }])
      await expect(store.readCounter('k')).resolves.toBe(0)
      await expect(store.readCounter('k')).resolves.toBe(12)
      expect(mockQuery.mock.calls[0][0]).toMatch(/expires_at > now\(\)/)
    })

    it('throws on a non-integer value', async () => {
      mockQuery.mockResolvedValueOnce([{ count: 'x' }])
      await expect(store.readCounter('k')).rejects.toThrow()
    })
  })

  describe('locks', () => {
    it('acquireLock is true on one row and false on none', async () => {
      mockQuery.mockResolvedValueOnce([{ acquired: 1 }]).mockResolvedValueOnce([]).mockResolvedValue([])
      await expect(store.acquireLock('lock', 60)).resolves.toBe(true)
      await expect(store.acquireLock('lock', 60)).resolves.toBe(false)
      const [text, params] = dataCalls()[0]
      expect(text).toMatch(/INSERT INTO kv_locks/)
      expect(text).toMatch(/WHERE l\.expires_at <= now\(\)/)
      expect(params).toEqual(['lock', 60])
    })

    it('lockTtlMs maps no row to -2 and parses the bigint string', async () => {
      mockQuery.mockResolvedValueOnce([]).mockResolvedValueOnce([{ ms: '41200' }])
      await expect(store.lockTtlMs('lock')).resolves.toBe(-2)
      await expect(store.lockTtlMs('lock')).resolves.toBe(41200)
    })

    it('releaseLock deletes by key', async () => {
      mockQuery.mockResolvedValueOnce([])
      await store.releaseLock('lock')
      expect(mockQuery.mock.calls[0][0]).toMatch(/DELETE FROM kv_locks WHERE key = \$1/)
      expect(mockQuery.mock.calls[0][1]).toEqual(['lock'])
    })
  })

  describe('summary cache', () => {
    it('reads a live summary or null', async () => {
      mockQuery.mockResolvedValueOnce([]).mockResolvedValueOnce([{ summary: 'text' }])
      await expect(store.readSummary('s')).resolves.toBeNull()
      await expect(store.readSummary('s')).resolves.toBe('text')
    })

    it('propagates a missing table on read (the route turns it into 503)', async () => {
      mockQuery.mockRejectedValueOnce(missingTable())
      await expect(store.readSummary('s')).rejects.toMatchObject({ code: '42P01' })
    })

    it('throws on a non-string summary', async () => {
      mockQuery.mockResolvedValueOnce([{ summary: { a: 1 } }])
      await expect(store.readSummary('s')).rejects.toThrow()
    })

    it('the if-absent write only replaces an expired row', async () => {
      mockQuery.mockResolvedValue([])
      await store.writeSummary('s', 'text', 60)
      await store.writeSummaryIfAbsent('s', 'text', 60)
      const [plain, ifAbsent] = mockQuery.mock.calls.map(([text]) => text)
      expect(plain).not.toMatch(/WHERE summary_cache\.expires_at <= now\(\)/)
      expect(ifAbsent).toMatch(/WHERE summary_cache\.expires_at <= now\(\)\s*$/)
      expect(mockQuery.mock.calls[1][1]).toEqual(['s', 'text', 60])
    })

    it('deletes by prefix with starts_with and refuses an empty prefix', async () => {
      mockQuery.mockResolvedValueOnce([{ n: 3 }])
      await expect(store.deleteSummariesByPrefix('prod:')).resolves.toBe(3)
      expect(mockQuery.mock.calls[0][0]).toMatch(/DELETE FROM summary_cache WHERE starts_with/)
      expect(mockQuery.mock.calls[0][0]).not.toMatch(/kv_counters|kv_locks|app_settings/)
      await expect(store.deleteSummariesByPrefix('')).rejects.toThrow()
    })
  })

  describe('settings', () => {
    it('writes the value as JSON text with a jsonb cast', async () => {
      mockQuery.mockResolvedValueOnce([])
      await store.writeSetting('k', [{ id: 'c' }])
      const [text, params] = mockQuery.mock.calls[0]
      expect(text).toMatch(/\$2::jsonb/)
      expect(params).toEqual(['k', '[{"id":"c"}]'])
    })

    it('reads the parsed value or null', async () => {
      mockQuery.mockResolvedValueOnce([]).mockResolvedValueOnce([{ value: [{ id: 'c' }] }])
      await expect(store.readSetting('k')).resolves.toBeNull()
      await expect(store.readSetting('k')).resolves.toEqual([{ id: 'c' }])
    })

    it('strips NUL and lone surrogates from nested strings before the jsonb cast', async () => {
      mockQuery.mockResolvedValueOnce([])
      const emoji = '\u{1F680}'
      await store.writeSetting('k', [{ id: 'c\u0000', title: `ok ${emoji} cut\uD83D` }])
      const json = mockQuery.mock.calls[0][1][1] as string
      expect(json).not.toMatch(/\\u0000|\\ud83d"/i)
      expect(JSON.parse(json)).toEqual([{ id: 'c', title: `ok ${emoji} cut` }])
    })

    it('refuses a value that is not JSON', async () => {
      await expect(store.writeSetting('k', undefined)).rejects.toThrow()
      expect(mockQuery).not.toHaveBeenCalled()
    })
  })

  describe('sweep', () => {
    const flush = () => new Promise((resolve) => setImmediate(resolve))
    const sweepRow = (n: number) => [{ counters: n, locks: 0, summaries: 0 }]

    it('is scheduled after a successful write at most once per interval, without waiting', async () => {
      let releaseSweep: () => void = () => {}
      mockQuery.mockImplementation((text: string) =>
        /WITH c AS/.test(text)
          ? new Promise((resolve) => {
              releaseSweep = () => resolve(sweepRow(0))
            })
          : Promise.resolve([{ count: 1 }])
      )
      // Resolves while the sweep is still pending
      await expect(store.incrementCounter('k', 60)).resolves.toBe(1)
      await store.incrementCounter('k', 60)
      await flush()
      expect(sweepCalls()).toHaveLength(1)
      releaseSweep()
      ;(Date.now as jest.Mock).mockReturnValue(NOW + store.SWEEP_INTERVAL_MS)
      await store.incrementCounter('k', 60)
      await flush()
      expect(sweepCalls()).toHaveLength(2)
      releaseSweep()
    })

    it('repeats while a batch comes back full, up to the batch limit', async () => {
      mockQuery
        .mockResolvedValueOnce(sweepRow(store.SWEEP_BATCH_SIZE))
        .mockResolvedValueOnce(sweepRow(3))
      await store.sweepExpired()
      expect(sweepCalls()).toHaveLength(2)

      mockQuery.mockReset().mockResolvedValue(sweepRow(store.SWEEP_BATCH_SIZE))
      await store.sweepExpired()
      expect(sweepCalls()).toHaveLength(store.SWEEP_MAX_BATCHES)
    })

    it('SQL deletes in bounded batches and re-checks expiry on the row it deletes', async () => {
      mockQuery.mockResolvedValue(sweepRow(0))
      await store.sweepExpired()
      const [text, params] = sweepCalls()[0]
      expect(params).toEqual([store.SWEEP_BATCH_SIZE])
      for (const table of ['kv_counters', 'kv_locks', 'summary_cache']) {
        expect(text).toContain(
          `DELETE FROM ${table} WHERE expires_at < now()\n    AND key IN (SELECT key FROM ${table} WHERE expires_at < now() LIMIT $1::int)`
        )
      }
      expect(text).not.toMatch(/app_settings/)
    })

    it('a failing sweep does not surface and is not retried on the next request', async () => {
      mockQuery.mockImplementation(async (text: string) => {
        if (/WITH c AS/.test(text)) throw new Error('sweep timeout')
        return [{ count: 1 }]
      })
      await expect(store.incrementCounter('k', 60)).resolves.toBe(1)
      await flush()
      await expect(store.incrementCounter('k', 60)).resolves.toBe(1)
      await flush()
      expect(sweepCalls()).toHaveLength(1)
      await expect(store.sweepExpired()).resolves.toBeUndefined()
    })

    it('is not scheduled after a lost lock', async () => {
      mockQuery.mockResolvedValue([])
      await store.acquireLock('lock', 60)
      await flush()
      expect(sweepCalls()).toHaveLength(0)
    })
  })
})
