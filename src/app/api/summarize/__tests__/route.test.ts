// In-memory stand-in for the cache module: no database, no network.
const mockStore = new Map<string, { value: any; expiresAt: number }>()
const mockState: {
  failStrict: boolean
  failSummaryRead: boolean
  // Fails one strict primitive, only for keys matching the pattern
  failOn: { fn: string; key: RegExp } | null
} = { failStrict: false, failSummaryRead: false, failOn: null }

jest.mock('@/lib/cache', () => {
  const live = (key: string) => {
    const entry = mockStore.get(key)
    if (!entry) return undefined
    if (entry.expiresAt <= Date.now()) {
      mockStore.delete(key)
      return undefined
    }
    return entry
  }
  const strict = <T extends (...args: any[]) => any>(name: string, fn: T) =>
    jest.fn(async (...args: Parameters<T>) => {
      if (mockState.failStrict) throw new Error('store down')
      const failOn = mockState.failOn
      if (failOn && failOn.fn === name && failOn.key.test(String(args[0]))) {
        throw new Error('store down')
      }
      return fn(...args)
    })
  const read = async (key: string) => live(key)?.value ?? null
  return {
    DURABLE_KEY_SEGMENT: 'durable:',
    getCachedData: jest.fn(read),
    getCachedSummary: jest.fn(async (key: string) => {
      if (mockState.failSummaryRead) throw new Error('relation "summary_cache" does not exist')
      return read(key)
    }),
    setCachedSummary: jest.fn(async (key: string, value: any, ttl: number) => {
      mockStore.set(key, { value, expiresAt: Date.now() + ttl * 1000 })
    }),
    strictIncrWithTtl: strict('strictIncrWithTtl', (key: string, ttl: number) => {
      const entry = live(key)
      const next = (Number(entry?.value) || 0) + 1
      mockStore.set(key, { value: next, expiresAt: entry?.expiresAt ?? Date.now() + ttl * 1000 })
      return next
    }),
    strictGetNumber: strict('strictGetNumber', (key: string) => Number(live(key)?.value) || 0),
    strictSetNx: strict('strictSetNx', (key: string, value: string, ttl: number) => {
      if (live(key)) return false
      mockStore.set(key, { value, expiresAt: Date.now() + ttl * 1000 })
      return true
    }),
    strictPttl: strict('strictPttl', (key: string) => {
      const entry = live(key)
      return entry ? entry.expiresAt - Date.now() : -2
    }),
    strictDel: strict('strictDel', (key: string) => {
      mockStore.delete(key)
    }),
  }
})

jest.mock('@/lib/ai/groq', () => ({
  summarizeArticle: jest.fn(),
  summarizeCategoryDigest: jest.fn(),
  summarizeCluster: jest.fn(),
}))

jest.mock('@/lib/homepage/dbHomepage', () => ({
  getCachedDbHomepage: jest.fn(),
}))

// PROJECT_PAUSED defaults to true, so without this every request short-
// circuits with 410 and none of the route's logic is exercised.
jest.mock('@/lib/config/projectState', () => ({
  isProjectPaused: jest.fn(() => false),
}))

import { POST } from '../route'
import * as cache from '@/lib/cache'
import { summarizeCategoryDigest, summarizeCluster } from '@/lib/ai/groq'
import { getCachedDbHomepage } from '@/lib/homepage/dbHomepage'
import { isProjectPaused } from '@/lib/config/projectState'
import { getSummaryCacheKey } from '@/lib/ai/summaryCache'
import { resolveCategorySource } from '@/lib/ai/summarySources'
import type { HomepageData } from '@/lib/homepage/homepageGenerator'
import type { Article, StoryCluster } from '@/types'

const mockSummarizeCluster = summarizeCluster as jest.MockedFunction<typeof summarizeCluster>
const mockSummarizeCategoryDigest = summarizeCategoryDigest as jest.MockedFunction<
  typeof summarizeCategoryDigest
>
const mockGetCachedDbHomepage = getCachedDbHomepage as jest.MockedFunction<
  typeof getCachedDbHomepage
>
const mockIsProjectPaused = isProjectPaused as jest.MockedFunction<typeof isProjectPaused>
const mockSetCachedSummary = cache.setCachedSummary as jest.Mock
const strictMocks = [
  cache.strictIncrWithTtl,
  cache.strictGetNumber,
  cache.strictSetNx,
  cache.strictPttl,
  cache.strictDel,
] as jest.Mock[]

const NOW = Date.UTC(2026, 10, 28, 12, 30, 0)
const HOUR_KEY = 'durable:summarize:budget:h:2026112812'
const DAY_KEY = 'durable:summarize:budget:d:20261128'
const VALID_SUMMARY = 'A cohesive multi-source summary with enough detail to be considered valid.'

function article(id: string, overrides: Partial<Article> = {}): Article {
  return {
    id,
    title: `Headline ${id}`,
    description: `Description for ${id}.`,
    url: `https://example.com/${id}`,
    urlToImage: '',
    publishedAt: '2026-11-28T10:00:00.000Z',
    source: { name: 'Reuters', url: '' },
    category: 'Technology',
    ...overrides,
  }
}

function snapshot(): HomepageData {
  const clusters: StoryCluster[] = [
    {
      id: 'st-1',
      clusterTitle: 'Chip export rules tighten',
      articleIds: ['a1', 'a2'],
      articles: [article('a1'), article('a2')],
    },
    {
      id: 'st-2',
      clusterTitle: 'Stored story',
      articleIds: ['b1'],
      articles: [article('b1')],
      summary: 'A stored summary written by the batch job for this story.',
    },
  ]
  return {
    storyClusters: clusters,
    unclusteredArticles: [],
    rateLimitMessage: null,
    topics: [],
    lastUpdated: new Date(NOW).toISOString(),
  }
}

function post(body: unknown, init: { contentType?: string; raw?: string } = {}) {
  return POST(
    new Request('http://localhost:3000/api/summarize', {
      method: 'POST',
      headers: { 'Content-Type': init.contentType ?? 'application/json' },
      body: init.raw ?? JSON.stringify(body),
    })
  )
}

const clusterBody = (id = 'st-1', n = 2) => ({ kind: 'cluster', id, n })
const GUARD = 'durable:summarize:'
const lockKey = (cacheKey: string) => `${GUARD}lock:${cacheKey}`
const gateKeys = () => [...mockStore.keys()].filter((k) => k.startsWith(GUARD))
const lockOrBudgetKeys = () =>
  gateKeys().filter((k) => k.startsWith(`${GUARD}lock:`) || k.startsWith(`${GUARD}budget:`))

describe('/api/summarize', () => {
  const envBackup = { ...process.env }

  beforeEach(() => {
    jest.clearAllMocks()
    mockStore.clear()
    mockState.failStrict = false
    mockState.failSummaryRead = false
    mockState.failOn = null
    jest.spyOn(Date, 'now').mockReturnValue(NOW)
    mockIsProjectPaused.mockReturnValue(false)
    mockGetCachedDbHomepage.mockResolvedValue(snapshot())
    mockSummarizeCluster.mockResolvedValue(VALID_SUMMARY)
    mockSummarizeCategoryDigest.mockResolvedValue(
      JSON.stringify({ lede: 'Chips set the tone.', takeaways: ['One', 'Two'] })
    )
    delete process.env.VERCEL
    delete process.env.SUMMARIZE_IP_LIMIT_10MIN
    delete process.env.SUMMARIZE_BUDGET_HOUR
    delete process.env.SUMMARIZE_BUDGET_DAY
    jest.spyOn(console, 'log').mockImplementation(() => {})
    jest.spyOn(console, 'warn').mockImplementation(() => {})
    jest.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    jest.restoreAllMocks()
    process.env = { ...envBackup }
  })

  it('returns 410 first while the project is paused', async () => {
    mockIsProjectPaused.mockReturnValue(true)
    const res = await post(null, { raw: 'x'.repeat(5000), contentType: 'text/plain' })
    expect(res.status).toBe(410)
  })

  describe('contract', () => {
    it.each([
      ['a text body', { raw: 'hello', contentType: 'text/plain' }],
      ['invalid JSON', { raw: '{not json' }],
      ['the old content payload', { raw: JSON.stringify({ articleId: 'x', content: 'text' }) }],
      ['an unknown kind', { raw: JSON.stringify({ kind: 'article', id: 'a1' }) }],
      ['extra keys', { raw: JSON.stringify({ ...clusterBody(), content: [] }) }],
      ['a bad cluster id', { raw: JSON.stringify(clusterBody('st_1/../x')) }],
      ['a long cluster id', { raw: JSON.stringify(clusterBody('a'.repeat(65))) }],
      ['n = 0', { raw: JSON.stringify(clusterBody('st-1', 0)) }],
      ['n > 500', { raw: JSON.stringify(clusterBody('st-1', 501)) }],
      ['fractional n', { raw: JSON.stringify(clusterBody('st-1', 1.5)) }],
      ['string n', { raw: JSON.stringify({ kind: 'cluster', id: 'st-1', n: '2' }) }],
      [
        'an unknown topic',
        { raw: JSON.stringify({ kind: 'category', topic: 'Nope', id: 'category-abc' }) },
      ],
      [
        'a prototype topic',
        { raw: JSON.stringify({ kind: 'category', topic: 'constructor', id: 'category-abc' }) },
      ],
      [
        'a bad category id',
        { raw: JSON.stringify({ kind: 'category', topic: '', id: 'category-ABC' }) },
      ],
      ['an array body', { raw: JSON.stringify([clusterBody()]) }],
    ])('rejects %s with 400 and no side effects', async (_name, init) => {
      const res = await post(null, init)
      expect(res.status).toBe(400)
      expect(mockSummarizeCluster).not.toHaveBeenCalled()
      expect(mockSummarizeCategoryDigest).not.toHaveBeenCalled()
      expect(gateKeys()).toEqual([])
      expect(mockGetCachedDbHomepage).not.toHaveBeenCalled()
    })

    it('rejects a body over 1 KB with 413', async () => {
      const raw = JSON.stringify({ ...clusterBody(), pad: 'x'.repeat(1100) })
      const res = await post(null, { raw })
      expect(res.status).toBe(413)
      expect(mockSummarizeCluster).not.toHaveBeenCalled()
      expect(gateKeys()).toEqual([])
    })
  })

  it('serves a cache hit on the hint key without touching any gate', async () => {
    mockState.failStrict = true
    mockStore.set(getSummaryCacheKey('cluster', 'st-1:2'), {
      value: 'Cached summary',
      expiresAt: NOW + 1000,
    })
    const res = await post(clusterBody())
    expect(res.status).toBe(200)
    expect((await res.json()).summary).toBe('Cached summary')
    strictMocks.forEach((fn) => expect(fn).not.toHaveBeenCalled())
    expect(mockGetCachedDbHomepage).not.toHaveBeenCalled()
    expect(mockSummarizeCluster).not.toHaveBeenCalled()
  })

  it('re-serializes a cached digest the store returns as an object', async () => {
    const digest = { lede: 'Markets moved on rate expectations.', takeaways: ['One', 'Two'] }
    mockStore.set(getSummaryCacheKey('category', 'category-abc1'), {
      value: digest,
      expiresAt: NOW + 1000,
    })
    const res = await post({ kind: 'category', topic: '', id: 'category-abc1' })
    expect(res.status).toBe(200)
    expect(JSON.parse((await res.json()).summary)).toEqual(digest)
    expect(mockSummarizeCategoryDigest).not.toHaveBeenCalled()
  })

  it('returns 404 for an unknown cluster and leaves lock and budget untouched', async () => {
    const res = await post(clusterBody('st-404', 3))
    expect(res.status).toBe(404)
    expect(mockSummarizeCluster).not.toHaveBeenCalled()
    expect(lockOrBudgetKeys()).toEqual([])
  })

  it('returns 404 for a topic with no stories and leaves lock and budget untouched', async () => {
    const res = await post({ kind: 'category', topic: 'Health', id: 'category-abc' })
    expect(res.status).toBe(404)
    expect(mockSummarizeCategoryDigest).not.toHaveBeenCalled()
    expect(lockOrBudgetKeys()).toEqual([])
  })

  it('returns a stored cluster summary with no generation, lock or budget', async () => {
    const res = await post(clusterBody('st-2', 1))
    expect(res.status).toBe(200)
    expect((await res.json()).summary).toBe(
      'A stored summary written by the batch job for this story.'
    )
    expect(mockSummarizeCluster).not.toHaveBeenCalled()
    expect(lockOrBudgetKeys()).toEqual([])
  })

  it('returns the stored daily digest for the whole-day view', async () => {
    const digest = JSON.stringify({ lede: 'Stored lede.', takeaways: [] })
    mockGetCachedDbHomepage.mockResolvedValue({ ...snapshot(), dailyDigest: digest })
    const res = await post({ kind: 'category', topic: '', id: 'category-abc' })
    expect(res.status).toBe(200)
    expect((await res.json()).summary).toBe(digest)
    expect(mockSummarizeCategoryDigest).not.toHaveBeenCalled()
    expect(lockOrBudgetKeys()).toEqual([])
  })

  it('generates from server content and writes only the server-derived key', async () => {
    // Client claims 5 members; the snapshot has 2.
    const res = await post(clusterBody('st-1', 5))
    expect(res.status).toBe(200)
    expect((await res.json()).summary).toBe(VALID_SUMMARY)

    expect(mockSummarizeCluster).toHaveBeenCalledTimes(1)
    const [articles, length, opts] = mockSummarizeCluster.mock.calls[0]
    expect(articles.map((a) => a.id)).toEqual(['a1', 'a2'])
    expect(length).toBe('long')
    expect(opts).toEqual({ fallbackOnLimit: false, skipCache: true })

    expect(mockSetCachedSummary).toHaveBeenCalledTimes(1)
    expect(mockSetCachedSummary.mock.calls[0][0]).toBe(getSummaryCacheKey('cluster', 'st-1:2'))
    expect(mockStore.has(getSummaryCacheKey('cluster', 'st-1:5'))).toBe(false)
    expect(mockStore.get(HOUR_KEY)?.value).toBe(1)
    expect(mockStore.get(DAY_KEY)?.value).toBe(1)
  })

  it('serves a hit on the server key when the hint key differs', async () => {
    mockStore.set(getSummaryCacheKey('cluster', 'st-1:2'), {
      value: 'Server-key summary',
      expiresAt: NOW + 1000,
    })
    const res = await post(clusterBody('st-1', 7))
    expect(res.status).toBe(200)
    expect((await res.json()).summary).toBe('Server-key summary')
    expect(mockSummarizeCluster).not.toHaveBeenCalled()
    expect(lockOrBudgetKeys()).toEqual([])
  })

  it('resolves a stale category hint under the server payload id', async () => {
    const source = resolveCategorySource(snapshot(), 'Technology')!
    expect(source.id).not.toBe('category-stale1')
    const res = await post({ kind: 'category', topic: 'Technology', id: 'category-stale1' })
    expect(res.status).toBe(200)
    expect(mockSummarizeCategoryDigest).toHaveBeenCalledWith(source.content, {
      fallbackOnLimit: false,
    })
    expect(mockSetCachedSummary).toHaveBeenCalledTimes(1)
    expect(mockSetCachedSummary.mock.calls[0][0]).toBe(getSummaryCacheKey('category', source.id))
    expect(mockStore.has(getSummaryCacheKey('category', 'category-stale1'))).toBe(false)

    // The next stale request is a server-key hit
    mockSummarizeCategoryDigest.mockClear()
    const again = await post({ kind: 'category', topic: 'Technology', id: 'category-stale2' })
    expect(again.status).toBe(200)
    expect(mockSummarizeCategoryDigest).not.toHaveBeenCalled()
  })

  it('returns 429 with Retry-After once the per-client window is used up', async () => {
    process.env.SUMMARIZE_IP_LIMIT_10MIN = '2'
    expect((await post(clusterBody('st-x1', 1))).status).toBe(404)
    expect((await post(clusterBody('st-x2', 1))).status).toBe(404)
    const res = await post(clusterBody('st-1', 2))
    expect(res.status).toBe(429)
    // 12:30:00 sits at the start of a 10-minute window
    expect(res.headers.get('Retry-After')).toBe('600')
    expect(mockGetCachedDbHomepage).toHaveBeenCalledTimes(2)
    expect(mockSummarizeCluster).not.toHaveBeenCalled()
  })

  it('returns 429 with Retry-After capped at 5s when a generation is in flight', async () => {
    const serverKey = getSummaryCacheKey('cluster', 'st-1:2')
    mockStore.set(lockKey(serverKey), { value: '1', expiresAt: NOW + 41_200 })
    const res = await post(clusterBody())
    expect(res.status).toBe(429)
    expect(res.headers.get('Retry-After')).toBe('5')
    expect(mockSummarizeCluster).not.toHaveBeenCalled()
    expect(mockStore.has(HOUR_KEY)).toBe(false)
  })

  it('keeps the lock after a failed generation and charges the budget once', async () => {
    mockSummarizeCluster.mockRejectedValueOnce(Object.assign(new Error('429'), { status: 429 }))
    const first = await post(clusterBody())
    // A Groq rate limit is a failed generation: 502, not 500
    expect(first.status).toBe(502)
    expect(mockSetCachedSummary).not.toHaveBeenCalled()

    const second = await post(clusterBody())
    expect(second.status).toBe(429)
    expect(Number(second.headers.get('Retry-After'))).toBe(5)
    expect(mockSummarizeCluster).toHaveBeenCalledTimes(1)
    expect(mockStore.get(HOUR_KEY)?.value).toBe(1)
  })

  it('reports a sentinel string as 502 and caches nothing', async () => {
    mockSummarizeCluster.mockResolvedValue(
      'An error occurred while generating the cluster summary.'
    )
    const res = await post(clusterBody())
    const data = await res.json()
    expect(res.status).toBe(502)
    expect(data.summary).toBeUndefined()
    expect(data.error).toBe('Summary unavailable')
    expect(mockSetCachedSummary).not.toHaveBeenCalled()
  })

  it('returns 503 without taking the lock when the hourly budget is used up', async () => {
    mockStore.set(HOUR_KEY, { value: 40, expiresAt: NOW + 3_600_000 })
    const res = await post(clusterBody())
    expect(res.status).toBe(503)
    expect(res.headers.get('Retry-After')).toBe('1800')
    expect(mockSummarizeCluster).not.toHaveBeenCalled()
    expect(gateKeys().some((k) => k.startsWith(`${GUARD}lock:`))).toBe(false)
  })

  it('returns 503 when the daily budget is used up', async () => {
    process.env.SUMMARIZE_BUDGET_DAY = '3'
    mockStore.set(DAY_KEY, { value: 3, expiresAt: NOW + 86_400_000 })
    const res = await post(clusterBody())
    expect(res.status).toBe(503)
    expect(res.headers.get('Retry-After')).toBe(String(11.5 * 3600))
    expect(mockSummarizeCluster).not.toHaveBeenCalled()
  })

  it('on a budget overrun at count time: 503, lock deleted, day counter untouched', async () => {
    mockStore.set(HOUR_KEY, { value: 40, expiresAt: NOW + 3_600_000 })
    // The peek reads a lower count than the INCR finds.
    ;(cache.strictGetNumber as jest.Mock).mockResolvedValueOnce(0).mockResolvedValueOnce(0)
    const res = await post(clusterBody())
    expect(res.status).toBe(503)
    expect(mockSummarizeCluster).not.toHaveBeenCalled()
    expect(mockStore.get(HOUR_KEY)?.value).toBe(41)
    expect(mockStore.has(DAY_KEY)).toBe(false)
    expect(gateKeys().some((k) => k.startsWith(`${GUARD}lock:`))).toBe(false)
  })

  it('fails closed with 503 and no generation when the limit store throws', async () => {
    mockState.failStrict = true
    const res = await post(clusterBody())
    expect(res.status).toBe(503)
    expect(mockSummarizeCluster).not.toHaveBeenCalled()
    expect(mockGetCachedDbHomepage).not.toHaveBeenCalled()
  })

  it('fails closed with 503 when the store throws after the per-client gate', async () => {
    ;(cache.strictSetNx as jest.Mock).mockRejectedValueOnce(new Error('store down'))
    const res = await post(clusterBody())
    expect(res.status).toBe(503)
    expect(mockSummarizeCluster).not.toHaveBeenCalled()
  })

  it('returns 503 when the snapshot cannot be read', async () => {
    mockGetCachedDbHomepage.mockRejectedValue(new Error('db down'))
    const res = await post(clusterBody())
    expect(res.status).toBe(503)
    expect(mockSummarizeCluster).not.toHaveBeenCalled()
    expect(lockOrBudgetKeys()).toEqual([])
  })

  it.each([
    ['a null cluster', [null]],
    ['non-array articles', [{ id: 'st-1', clusterTitle: 'x', articleIds: [], articles: 'bad' }]],
    [
      'a non-string title',
      [{ id: 'st-1', clusterTitle: 'x', articleIds: [], articles: [{ id: 'a1', title: 7 }] }],
    ],
    ['a non-array cluster list', 'bad'],
  ])('treats a snapshot with %s as not found, not a 500', async (_name, storyClusters) => {
    mockGetCachedDbHomepage.mockResolvedValue({ ...snapshot(), storyClusters } as any)
    for (const body of [clusterBody(), { kind: 'category', topic: '', id: 'category-abc' }]) {
      const res = await post(body)
      expect(res.status).toBe(404)
    }
    expect(mockSummarizeCluster).not.toHaveBeenCalled()
    expect(lockOrBudgetKeys()).toEqual([])
  })

  it('keeps a well-formed cluster next to malformed entries', async () => {
    const data = snapshot()
    mockGetCachedDbHomepage.mockResolvedValue({
      ...data,
      storyClusters: [null, 42, ...data.storyClusters] as any,
    })
    const res = await post(clusterBody())
    expect(res.status).toBe(200)
    expect(mockSummarizeCluster).toHaveBeenCalledTimes(1)
  })

  it('returns 503 with lock and budget untouched when resolving throws', async () => {
    const data = snapshot()
    Object.defineProperty(data.storyClusters[0], 'articles', {
      get() {
        throw new Error('boom')
      },
    })
    mockGetCachedDbHomepage.mockResolvedValue(data)
    const res = await post(clusterBody())
    expect(res.status).toBe(503)
    expect(mockSummarizeCluster).not.toHaveBeenCalled()
    expect(lockOrBudgetKeys()).toEqual([])
  })

  it('reads the summary cache through getCachedSummary', async () => {
    await post(clusterBody())
    expect(cache.getCachedSummary).toHaveBeenCalledWith(getSummaryCacheKey('cluster', 'st-1:2'))
  })

  describe('store failures fail closed', () => {
    it('a failing summary read on the hint key is 503 before any gate or generation', async () => {
      mockState.failSummaryRead = true
      const res = await post(clusterBody())
      expect(res.status).toBe(503)
      expect(res.headers.get('Retry-After')).toBe('30')
      strictMocks.forEach((fn) => expect(fn).not.toHaveBeenCalled())
      expect(mockGetCachedDbHomepage).not.toHaveBeenCalled()
      expect(mockSummarizeCluster).not.toHaveBeenCalled()
    })

    it('a failing summary read on the server key is 503 with lock and budget untouched', async () => {
      const read = cache.getCachedSummary as jest.Mock
      const impl = read.getMockImplementation()!
      read.mockImplementationOnce(impl).mockImplementationOnce(async () => {
        throw new Error('fetch failed')
      })
      // Hint key st-1:7 differs from the server key st-1:2
      const res = await post(clusterBody('st-1', 7))
      expect(res.status).toBe(503)
      expect(read).toHaveBeenCalledTimes(2)
      expect(mockSummarizeCluster).not.toHaveBeenCalled()
      expect(lockOrBudgetKeys()).toEqual([])
    })

    it.each([
      ['the per-client 10-minute counter', 'strictIncrWithTtl', /:ip:.*:m:/],
      ['the per-client day counter', 'strictIncrWithTtl', /:ip:.*:d:/],
      ['the budget peek', 'strictGetNumber', /budget:/],
      ['the lock', 'strictSetNx', /lock:/],
      ['the hourly budget count', 'strictIncrWithTtl', /budget:h:/],
      ['the daily budget count', 'strictIncrWithTtl', /budget:d:/],
    ])('a store error at %s is 503 and never generates', async (_name, fn, key) => {
      mockState.failOn = { fn, key }
      const res = await post(clusterBody())
      expect(res.status).toBe(503)
      expect(res.headers.get('Retry-After')).toBe('30')
      expect(mockSummarizeCluster).not.toHaveBeenCalled()
      expect(mockSetCachedSummary).not.toHaveBeenCalled()
    })

    it('a store error reading the lock TTL is 503 and never generates', async () => {
      const serverKey = getSummaryCacheKey('cluster', 'st-1:2')
      mockStore.set(lockKey(serverKey), { value: '1', expiresAt: NOW + 30_000 })
      mockState.failOn = { fn: 'strictPttl', key: /lock:/ }
      const res = await post(clusterBody())
      expect(res.status).toBe(503)
      expect(mockSummarizeCluster).not.toHaveBeenCalled()
    })

    it('a failing summary write still returns the generated summary', async () => {
      mockSetCachedSummary.mockRejectedValueOnce(new Error('store down'))
      const res = await post(clusterBody())
      expect(res.status).toBe(200)
      expect((await res.json()).summary).toBe(VALID_SUMMARY)
    })
  })

  it('resolves only from the shared DB snapshot, never the legacy cache entry', async () => {
    mockGetCachedDbHomepage.mockResolvedValue(null)
    mockStore.set('homepage-result', { value: snapshot(), expiresAt: NOW + 1000 })
    const res = await post(clusterBody())
    expect(res.status).toBe(404)
    expect(mockSummarizeCluster).not.toHaveBeenCalled()
  })
})
