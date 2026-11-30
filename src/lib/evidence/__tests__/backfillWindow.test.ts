import {
  DEFAULT_CHUNK_RETENTION_DAYS,
  MAX_CHUNK_RETENTION_DAYS,
  MIN_CHUNK_RETENTION_DAYS,
  backfillMissingChunks,
  chunkRetentionDays,
  chunkWindowDays,
  pruneExpiredChunks,
} from '../persist'

// No DB: getSql returns a recorder that captures each query and replies from
// a queue (default: no rows), so nothing is ever written anywhere.
const queries: { text: string; values: unknown[] }[] = []
const replies: unknown[][] = []
jest.mock('../db', () => ({
  getSql: () =>
    async (strings: TemplateStringsArray, ...values: unknown[]) => {
      queries.push({ text: strings.join('$?'), values })
      return replies.shift() ?? []
    },
}))
jest.mock('../embeddings', () => ({
  embedTexts: jest.fn(async () => {
    throw new Error('backfill must not embed when no rows are selected')
  }),
}))

const ENV_KEYS = ['CHUNK_WINDOW_DAYS', 'CHUNK_RETENTION_DAYS'] as const
const ORIGINAL = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))

afterEach(() => {
  queries.length = 0
  replies.length = 0
  for (const k of ENV_KEYS) {
    if (ORIGINAL[k] === undefined) delete process.env[k]
    else process.env[k] = ORIGINAL[k]
  }
  jest.restoreAllMocks()
})

describe('chunkRetentionDays', () => {
  it('defaults to 7 days', () => {
    delete process.env.CHUNK_RETENTION_DAYS
    expect(DEFAULT_CHUNK_RETENTION_DAYS).toBe(7)
    expect(chunkRetentionDays()).toBe(7)
  })

  it('honours CHUNK_RETENTION_DAYS', () => {
    process.env.CHUNK_RETENTION_DAYS = '30'
    expect(chunkRetentionDays()).toBe(30)
  })

  it('never goes below the 3-day floor that covers the 48 h clustering window', () => {
    expect(MIN_CHUNK_RETENTION_DAYS).toBe(3)
    for (const low of ['1', '2']) {
      process.env.CHUNK_RETENTION_DAYS = low
      expect(chunkRetentionDays()).toBe(3)
    }
  })

  it('falls back to the default for non-positive or garbage values', () => {
    for (const bad of ['0', '-5', 'abc', ' ', '7days', '1e3', '7.5', '0x10']) {
      process.env.CHUNK_RETENTION_DAYS = bad
      expect(chunkRetentionDays()).toBe(7)
    }
  })

  it('never goes above the 365-day ceiling', () => {
    expect(MAX_CHUNK_RETENTION_DAYS).toBe(365)
    process.env.CHUNK_RETENTION_DAYS = '100000'
    expect(chunkRetentionDays()).toBe(365)
    process.env.CHUNK_RETENTION_DAYS = ' 30 '
    expect(chunkRetentionDays()).toBe(30)
  })
})

describe('chunkWindowDays (backfill)', () => {
  it('equals the retention window by default, so backfill never re-creates pruned chunks', () => {
    delete process.env.CHUNK_WINDOW_DAYS
    delete process.env.CHUNK_RETENTION_DAYS
    expect(chunkWindowDays()).toBe(7)
    process.env.CHUNK_RETENTION_DAYS = '10'
    expect(chunkWindowDays()).toBe(10)
  })

  it('lets CHUNK_WINDOW_DAYS narrow the window but never widen it past retention', () => {
    delete process.env.CHUNK_RETENTION_DAYS
    process.env.CHUNK_WINDOW_DAYS = '5'
    expect(chunkWindowDays()).toBe(5)
    process.env.CHUNK_WINDOW_DAYS = '30'
    expect(chunkWindowDays()).toBe(7)
  })

  it('ignores non-positive or garbage values', () => {
    for (const bad of ['0', '-5', 'abc']) {
      process.env.CHUNK_WINDOW_DAYS = bad
      expect(chunkWindowDays()).toBe(7)
    }
  })
})

describe('pruneExpiredChunks', () => {
  const silent = () => {}

  it('deletes only article_chunks, cut off at max(published_at) minus the retention window', async () => {
    delete process.env.CHUNK_RETENTION_DAYS
    replies.push([{ n: 0 }])
    const result = await pruneExpiredChunks(2000, silent)
    expect(result).toEqual({ deleted: 0, retentionDays: 7 })
    expect(queries).toHaveLength(1)
    const { text, values } = queries[0]
    expect(text).toMatch(/DELETE FROM article_chunks WHERE id IN/)
    expect(text).not.toMatch(/DELETE FROM articles/)
    expect(text).toMatch(
      /a\.published_at < LEAST\(\(SELECT max\(published_at\) FROM articles\), now\(\)\)\s*- make_interval\(days => \$\?::int\)/
    )
    expect(values).toContain(7)
    expect(text).not.toMatch(/now\(\)\s*-|current_timestamp|current_date|localtimestamp/i)
  })

  it('uses the same cutoff as backfill (complementary predicates, same window)', async () => {
    process.env.CHUNK_RETENTION_DAYS = '9'
    replies.push([{ n: 0 }])
    await pruneExpiredChunks(2000, silent)
    await backfillMissingChunks()
    expect(queries[0].values).toContain(9)
    expect(queries[1].values).toContain(9)
    expect(queries[1].text).toMatch(/a\.published_at >= LEAST\(\(SELECT max\(published_at\) FROM articles\), now\(\)\)/)
  })

  it('loops in batches until a short batch, and reports the total', async () => {
    replies.push([{ n: 2 }], [{ n: 2 }], [{ n: 1 }])
    const lines: string[] = []
    const result = await pruneExpiredChunks(2, (l) => lines.push(l))
    expect(result.deleted).toBe(5)
    expect(queries).toHaveLength(3)
    for (const q of queries) expect(q.values).toContain(2)
    expect(lines).toHaveLength(3)
    expect(lines[2]).toMatch(/pruned 5 chunks older than 7 days/)
  })

  it('clamps a too-small env value to the floor before it reaches SQL', async () => {
    process.env.CHUNK_RETENTION_DAYS = '1'
    replies.push([{ n: 0 }])
    await pruneExpiredChunks(2000, silent)
    expect(queries[0].values).toContain(3)
    expect(queries[0].values).not.toContain(1)
  })
})

describe('backfillMissingChunks window', () => {
  it('anchors the cutoff on max(published_at), not the clock', async () => {
    delete process.env.CHUNK_WINDOW_DAYS
    delete process.env.CHUNK_RETENTION_DAYS
    await backfillMissingChunks()
    expect(queries).toHaveLength(1)
    const { text, values } = queries[0]
    expect(text).toMatch(
      /a\.published_at >= LEAST\(\(SELECT max\(published_at\) FROM articles\), now\(\)\)\s*- make_interval\(days => \$\?::int\)/
    )
    expect(values).toContain(7)
    // now() only caps the anchor; the window is never "now() minus N days"
    expect(text).not.toMatch(/now\(\)\s*-|current_timestamp|current_date|localtimestamp/i)
  })

  it('passes the env-overridden window into the query', async () => {
    process.env.CHUNK_WINDOW_DAYS = '5'
    await backfillMissingChunks()
    expect(queries[0].values).toContain(5)
  })

  it('never reads the JS clock to compute the cutoff', async () => {
    const dateNow = jest.spyOn(Date, 'now')
    const RealDate = Date
    const ctor = jest
      .spyOn(global, 'Date')
      .mockImplementation(((...args: ConstructorParameters<typeof Date>) =>
        new RealDate(...args)) as unknown as () => Date)
    await backfillMissingChunks()
    expect(dateNow).not.toHaveBeenCalled()
    expect(ctor).not.toHaveBeenCalled()
    for (const v of queries[0].values) expect(v).not.toBeInstanceOf(RealDate)
  })
})
