// /api/summarize with the real cache module and pgStore over a fake driver:
// every store failure must be a 503 before any LLM call.
const mockQuery = jest.fn()

jest.mock('@/lib/evidence/db', () => ({
  getSql: () => ({ query: mockQuery }),
}))

jest.mock('@/lib/ai/groq', () => ({
  summarizeArticle: jest.fn(),
  summarizeCategoryDigest: jest.fn(),
  summarizeCluster: jest.fn(),
}))

jest.mock('@/lib/homepage/dbHomepage', () => ({
  getCachedDbHomepage: jest.fn(),
}))

jest.mock('@/lib/config/projectState', () => ({
  isProjectPaused: jest.fn(() => false),
}))

import { POST } from '../route'
import { summarizeCluster } from '@/lib/ai/groq'
import { getCachedDbHomepage } from '@/lib/homepage/dbHomepage'
import { resetSweepTimer } from '@/lib/cache/pgStore'

const mockSummarizeCluster = summarizeCluster as jest.MockedFunction<typeof summarizeCluster>
const mockGetCachedDbHomepage = getCachedDbHomepage as jest.Mock

const SUMMARY = 'A cohesive multi-source summary with enough detail to be considered valid.'

const snapshot = {
  storyClusters: [
    {
      id: 'st-1',
      clusterTitle: 'Chip export rules tighten',
      articleIds: ['a1', 'a2'],
      articles: ['a1', 'a2'].map((id) => ({
        id,
        title: `Headline ${id}`,
        description: `Description for ${id}.`,
        url: `https://example.com/${id}`,
        urlToImage: '',
        publishedAt: '2026-11-28T10:00:00.000Z',
        source: { name: 'Reuters', url: '' },
        category: 'Technology',
      })),
    },
  ],
  unclusteredArticles: [],
  rateLimitMessage: null,
  topics: [],
  lastUpdated: '2026-11-28T12:00:00.000Z',
}

const post = () =>
  POST(
    new Request('http://localhost:3000/api/summarize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-real-ip': '203.0.113.9' },
      body: JSON.stringify({ kind: 'cluster', id: 'st-1', n: 2 }),
    })
  )

/** A driver that answers every statement like an empty, healthy database. */
async function healthy(text: string): Promise<any[]> {
  if (/INSERT INTO kv_counters/.test(text)) return [{ count: 1 }]
  if (/INSERT INTO kv_locks/.test(text)) return [{ acquired: 1 }]
  if (/WITH c AS/.test(text)) return [{ counters: 0, locks: 0, summaries: 0 }]
  return []
}

describe('/api/summarize store failures (real cache module)', () => {
  const envBackup = { ...process.env }

  beforeEach(() => {
    jest.clearAllMocks()
    resetSweepTimer()
    process.env.VERCEL = '1'
    process.env.DATABASE_URL = 'postgres://user@db.invalid/test'
    process.env.CACHE_PREFIX = 'test:'
    mockGetCachedDbHomepage.mockResolvedValue(snapshot)
    mockSummarizeCluster.mockResolvedValue(SUMMARY)
    mockQuery.mockImplementation(healthy)
    jest.spyOn(console, 'error').mockImplementation(() => {})
    jest.spyOn(console, 'warn').mockImplementation(() => {})
    jest.spyOn(console, 'log').mockImplementation(() => {})
  })

  afterEach(() => {
    jest.restoreAllMocks()
    process.env = { ...envBackup }
  })

  it('generates once when the store is healthy (control)', async () => {
    const res = await post()
    expect(res.status).toBe(200)
    expect(mockSummarizeCluster).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['a network error', () => new Error('fetch failed')],
    ['an abort timeout', () => Object.assign(new Error('This operation was aborted'), { name: 'TimeoutError' })],
    [
      'a missing table',
      () => Object.assign(new Error('relation "summary_cache" does not exist'), { code: '42P01' }),
    ],
    ['an unexpected result shape', () => null],
  ])('%s on every statement is 503 with no generation', async (_name, make) => {
    mockQuery.mockImplementation(async () => {
      const err = make()
      if (err) throw err
      return { rows: 'not an array' }
    })
    const res = await post()
    expect(res.status).toBe(503)
    expect(res.headers.get('Retry-After')).toBe('30')
    expect(mockSummarizeCluster).not.toHaveBeenCalled()
  })

  it.each([
    ['summary_cache reads', /FROM summary_cache/],
    ['kv_counters writes', /INSERT INTO kv_counters/],
    ['kv_counters reads', /FROM kv_counters WHERE key/],
    ['kv_locks writes', /INSERT INTO kv_locks/],
  ])('a failure only on %s is 503 with no generation', async (_name, pattern) => {
    mockQuery.mockImplementation(async (text: string) => {
      if (pattern.test(text)) throw new Error('fetch failed')
      return healthy(text)
    })
    const res = await post()
    expect(res.status).toBe(503)
    expect(mockSummarizeCluster).not.toHaveBeenCalled()
  })

  it('on Vercel without a DB URL every request is 503 and the driver is never used', async () => {
    delete process.env.DATABASE_URL
    delete process.env.POSTGRES_URL
    const res = await post()
    expect(res.status).toBe(503)
    expect(mockQuery).not.toHaveBeenCalled()
    expect(mockSummarizeCluster).not.toHaveBeenCalled()
  })

  it('a failing sweep does not block a healthy request', async () => {
    mockQuery.mockImplementation(async (text: string) => {
      if (/WITH c AS/.test(text)) throw new Error('sweep timeout')
      return healthy(text)
    })
    const res = await post()
    expect(res.status).toBe(200)
  })

  it('a failing summary write still returns the summary', async () => {
    mockQuery.mockImplementation(async (text: string) => {
      if (/INSERT INTO summary_cache/.test(text)) throw new Error('fetch failed')
      return healthy(text)
    })
    const res = await post()
    expect(res.status).toBe(200)
    expect((await res.json()).summary).toBe(SUMMARY)
  })
})
