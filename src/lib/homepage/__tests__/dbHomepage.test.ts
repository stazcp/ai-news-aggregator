import {
  DB_BUILD_TIMEOUT_MS,
  DB_READ_ABANDON_MS,
  HOMEPAGE_CACHE_REVALIDATE_SECONDS,
  HOMEPAGE_CACHE_TAG,
  HOMEPAGE_MAX_STALENESS_MS,
  HOMEPAGE_SHARED_CACHE_MAX_BYTES,
  getCachedDbHomepage,
  getHomepageDataFromDb,
  getHomepageSnapshot,
  getMemoDbHomepage,
  mapArticleRow,
  mapTrendingTopics,
  resetSharedHomepageCacheStateForTests,
} from '../dbHomepage'
import { unstable_cache } from 'next/cache'
import { getSql } from '@/lib/evidence/db'
import { getCachedData, setCachedData, setCachedSummaryIfAbsent } from '@/lib/cache'
import { buildCategorySummaryPayload, filterByTopic, topicForCategory } from '@/lib/utils'
import { getSummaryCacheKey } from '@/lib/ai/summaryCache'
import { TOPIC_KEYWORDS } from '@/lib/topics'
import { linkRelatedClusters } from '@/lib/clustering/textCluster'
import type { StoryCluster } from '@/types'

jest.mock('@/lib/evidence/db')
// unstable_cache has no cache outside a Next request. mockSharedCache is a
// fake of the Next data cache's stale-while-revalidate contract (read from
// unstable-cache.js): a miss runs the build in the foreground and stores its
// result, a thrown build stores nothing and propagates; a stale hit returns the
// stored value at once and rebuilds in the background, where a throw is
// swallowed and the stale value kept; stored values are JSON round-tripped.
type Build = () => Promise<unknown>
const fakeDataCache = {
  entry: null as null | { body: string; storedAt: number },
  background: [] as Promise<unknown>[],
  layerError: null as null | Error,
  writes: 0,
}
function fakeStore(value: unknown) {
  fakeDataCache.entry = { body: JSON.stringify(value), storedAt: Date.now() }
  fakeDataCache.writes++
}
const mockSharedCache = jest.fn(async (build: Build) => {
  if (fakeDataCache.layerError) throw fakeDataCache.layerError
  const stored = fakeDataCache.entry
  if (stored) {
    if (Date.now() - stored.storedAt > 300_000) {
      fakeDataCache.background.push(build().then(fakeStore, () => {}))
    }
    return JSON.parse(stored.body)
  }
  const value = await build()
  fakeStore(value)
  return value
})
const fakeDataCacheImpl = mockSharedCache.getMockImplementation()!
jest.mock('next/cache', () => ({
  unstable_cache: jest.fn((build: Build) => () => mockSharedCache(build)),
  revalidateTag: jest.fn(),
}))
jest.mock('@/lib/cache')
jest.mock('@/lib/clustering/textCluster', () => ({
  ...jest.requireActual('@/lib/clustering/textCluster'),
  linkRelatedClusters: jest.fn((clusters: StoryCluster[]) => clusters.map((c) => ({ ...c }))),
}))

const mockGetSql = getSql as jest.MockedFunction<typeof getSql>
const mockLinkRelatedClusters = linkRelatedClusters as jest.MockedFunction<
  typeof linkRelatedClusters
>
const mockGetCachedData = getCachedData as jest.MockedFunction<typeof getCachedData>
const mockSetCachedData = setCachedData as jest.MockedFunction<typeof setCachedData>
const mockSeed = setCachedSummaryIfAbsent as jest.MockedFunction<typeof setCachedSummaryIfAbsent>

const DIGEST_PAYLOAD_OPTIONS = {
  maxClusters: 4,
  maxArticlesPerCluster: 2,
  maxStandaloneArticles: 0,
}

const LONG_BODY = 'Chipmakers scramble as new export rules land. '.repeat(12).trim()

const TODAY_UTC = new Date().toISOString().slice(0, 10)
const YESTERDAY_UTC = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10)

let clusterRows: any[]
let memberRows: any[]
let unclusteredRows: any[]
let entityRows: any[]
let digestRows: any[]
let lastSeenRows: any[]

// Member times in the fixture are written for an anchor of 08-30 10:30; a
// test that moves the anchor gets them moved with it, so the stories stay
// inside the selection's breadth window.
const FIXTURE_ANCHOR = Date.parse('2026-08-30T10:30:00.000Z')
function clusterRowsAtAnchor() {
  const anchor = Date.parse(String(lastSeenRows[0]?.last_updated ?? ''))
  if (!Number.isFinite(anchor)) return clusterRows
  const shift = anchor - FIXTURE_ANCHOR
  return clusterRows.map((row) => ({
    ...row,
    members: row.members?.map((m: any) => ({
      ...m,
      published_at: new Date(Date.parse(m.published_at) + shift).toISOString(),
    })),
  }))
}

const mockSql = jest.fn((strings: TemplateStringsArray) => {
  const query = Array.isArray(strings) ? strings.join(' ') : String(strings)
  if (query.includes('max(last_seen_at)')) return Promise.resolve(lastSeenRows)
  if (query.includes('FROM story_clusters')) return Promise.resolve(clusterRowsAtAnchor())
  if (query.includes('NOT EXISTS')) return Promise.resolve(unclusteredRows)
  if (query.includes('FROM cluster_articles ca')) return Promise.resolve(memberRows)
  if (query.includes('FROM article_entities')) return Promise.resolve(entityRows)
  if (query.includes('FROM category_digests')) return Promise.resolve(digestRows)
  return Promise.resolve([])
})

beforeEach(() => {
  jest.clearAllMocks()
  process.env.CACHE_TTL_SECONDS = '3600'
  mockGetSql.mockReturnValue(mockSql as any)
  mockGetCachedData.mockResolvedValue(null)
  mockSetCachedData.mockResolvedValue()
  mockSeed.mockResolvedValue()
  jest.spyOn(console, 'log').mockImplementation(() => {})
  jest.spyOn(console, 'warn').mockImplementation(() => {})

  clusterRows = [
    {
      id: 'st-2',
      title: 'Chip export rules tighten',
      category: 'Technology',
      summary:
        'A persisted multi-sentence cluster summary that is comfortably long enough for the UI to render immediately without requesting a fresh one from Groq.',
      severity_level: 3,
      severity_label: 'Tech/Business',
      score: 9.5,
      image_urls: ['https://img.example/a.jpg', 'https://img.example/b.jpg'],
      // Member rows the selection query returns (storySelection)
      members: [
        { id: 'ev-1', source: 'the-verge', title: 'Nvidia hit by new export rules', published_at: '2026-08-30T08:00:00.000Z' },
        { id: 'ev-2', source: 'reuters', title: 'Chip rules ripple through supply chain', published_at: '2026-08-30T07:00:00.000Z' },
      ],
    },
    {
      id: 'st-1',
      title: 'Rate cut speculation grows',
      category: 'Business',
      summary: null,
      severity_level: null,
      severity_label: null,
      score: 3.1,
      image_urls: null,
      // Two outlets: the page never shows a single-outlet story
      members: [
        { id: 'ev-3', source: 'bbc-news', title: 'Fed watchers eye cuts', published_at: '2026-08-30T06:00:00.000Z' },
        { id: 'ev-3b', source: 'ft', title: 'Rate cut bets build', published_at: '2026-08-30T06:00:00.000Z' },
      ],
    },
  ]

  memberRows = [
    {
      cluster_id: 'st-2',
      id: 'ev-1',
      title: 'Nvidia hit by new export rules',
      url: 'https://example.com/ev-1',
      source: 'the-verge',
      category: 'Technology',
      published_at: '2026-08-30T08:00:00.000Z',
      body: LONG_BODY,
      raw_json: {
        id: 'ev-1',
        title: 'Nvidia hit by new export rules',
        url: 'https://example.com/ev-1',
        urlToImage: 'https://img.example/a.jpg',
        imageWidth: 1200,
        imageHeight: 630,
        publishedAt: '2026-08-30T08:00:00.000Z',
        source: { name: 'The Verge', url: 'https://www.theverge.com' },
        category: 'Technology',
      },
    },
    {
      cluster_id: 'st-2',
      id: 'ev-2',
      title: 'Chip rules ripple through supply chain',
      url: 'https://example.com/ev-2',
      source: 'reuters',
      category: 'Technology',
      published_at: '2026-08-30T07:00:00.000Z',
      body: 'Short body.',
      raw_json: null,
    },
    {
      cluster_id: 'st-1',
      id: 'ev-3',
      title: 'Fed watchers eye cuts',
      url: 'https://example.com/ev-3',
      source: 'bbc-news',
      category: 'Business',
      published_at: '2026-08-30T06:00:00.000Z',
      body: 'Markets priced in a cut.',
      raw_json: {
        urlToImage: '',
        source: { name: 'BBC News', url: 'https://www.bbc.co.uk' },
      },
    },
  ]

  unclusteredRows = [
    {
      id: 'ev-9',
      title: 'Standalone science story',
      url: 'https://example.com/ev-9',
      source: 'ars-technica',
      category: 'Science',
      published_at: '2026-08-30T05:00:00.000Z',
      body: 'A standalone article body.',
      raw_json: {
        urlToImage: 'https://img.example/z.jpg',
        source: { name: 'Ars Technica', url: 'https://arstechnica.com' },
      },
    },
  ]

  entityRows = [
    { name: 'OpenAI', type: 'company', article_count: 7 },
    { name: 'Ukraine', type: 'geography', article_count: 5 },
    { name: 'Bitcoin', type: 'theme', article_count: 3 },
    { name: 'Quantum Widgets Inc', type: 'company', article_count: 2 },
  ]

  digestRows = []
  lastSeenRows = [{ last_updated: '2026-08-30T10:30:00.000Z' }]
})

afterEach(() => {
  jest.restoreAllMocks()
  delete process.env.CACHE_TTL_SECONDS
})

// clearAllMocks keeps implementations, so a test that makes sql reject would
// otherwise leak into the next one.
const originalSqlImpl = mockSql.getMockImplementation()
afterEach(() => {
  if (originalSqlImpl) mockSql.mockImplementation(originalSqlImpl)
})

describe('getHomepageDataFromDb', () => {
  it('returns stories in read-time rank order with stable ids, severity, score and imageUrls', async () => {
    const result = await getHomepageDataFromDb()

    expect(result).not.toBeNull()
    expect(result!.storyClusters.map((c) => c.id)).toEqual(['st-2', 'st-1'])

    const [top, second] = result!.storyClusters
    expect(top.clusterTitle).toBe('Chip export rules tighten')
    expect(top.articleIds).toEqual(['ev-1', 'ev-2'])
    // The read-time rank (anchor 10:30; outlets counted at 08:00 and 07:00),
    // not the stored score of 9.5
    expect(top.score).toBeCloseTo(Math.log(1 + 0.5 ** (2.5 / 8) + 0.5 ** (3.5 / 8)), 6)
    expect(top.severity).toEqual({ level: 3, label: 'Tech/Business' })
    expect(top.imageUrls).toEqual(['https://img.example/a.jpg', 'https://img.example/b.jpg'])

    expect(second.articleIds).toEqual(['ev-3'])
    expect(second.severity).toBeUndefined()
    expect(second.imageUrls).toBeUndefined()
    expect(result!.rateLimitMessage).toBeNull()
  })

  it('anchors every window on the newest data, not the clock, when ingest has stalled', async () => {
    // The outage that motivated this: ingest dead for 22 days, so a clock-
    // anchored window was empty and the old fallback served the highest-scoring
    // stories of the whole archive, two months old. Windows must be measured
    // back from the newest rows that exist.
    lastSeenRows = [
      { last_updated: '2026-10-24T10:30:00.000Z', newest_article: '2026-10-24T15:30:00.000Z' },
    ]
    const calls: { query: string; values: unknown[] }[] = []
    mockSql.mockImplementation(((strings: TemplateStringsArray, ...values: unknown[]) => {
      const query = Array.isArray(strings) ? strings.join(' ') : String(strings)
      calls.push({ query, values })
      return originalSqlImpl!(strings)
    }) as any)
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {})

    const result = await getHomepageDataFromDb()

    expect(result!.storyClusters.map((c) => c.id)).toEqual(['st-2', 'st-1'])
    const windowed = (needle: string) => calls.filter((c) => c.query.includes(needle))
    const clusterQueries = windowed('last_seen_at >')
    expect(clusterQueries).toHaveLength(1)
    expect(clusterQueries[0].values).toContain('2026-10-24T10:30:00.000Z')
    expect(windowed('NOT EXISTS')[0].values).toContain('2026-10-24T15:30:00.000Z')
    expect(windowed('FROM article_entities')[0].values).toContain('2026-10-24T15:30:00.000Z')
    expect(windowed('FROM category_digests')[0].values).toContain('2026-10-24')
    expect(calls.some((c) => /now\(\)/.test(c.query))).toBe(false)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('ingest pipeline is likely failing'))
  })

  it('returns null without further queries when the DB has no stories at all', async () => {
    mockSql.mockImplementation((strings: TemplateStringsArray) => {
      const query = Array.isArray(strings) ? strings.join(' ') : String(strings)
      if (query.includes('FROM story_clusters')) return Promise.resolve([])
      throw new Error(`unexpected query after an empty cluster set: ${query}`)
    })

    await expect(getHomepageDataFromDb()).resolves.toBeNull()
  })

  it('serves the related-cluster links the UI gates its coverage pills on', async () => {
    // linkRelatedClusters returns a NEW array instead of mutating; serving the
    // pre-link array silently drops related-coverage pills and the modal.
    mockLinkRelatedClusters.mockImplementationOnce((clusters) =>
      clusters.map((c, i) => ({ ...c, relatedClusterIds: i === 0 ? ['st-99'] : [] }))
    )

    const result = await getHomepageDataFromDb()

    expect(result!.storyClusters[0].relatedClusterIds).toEqual(['st-99'])
  })

  it('passes persisted cluster summaries through so the UI renders them without Groq', async () => {
    const result = await getHomepageDataFromDb()

    expect(result!.storyClusters[0].summary).toBe(clusterRows[0].summary)
    expect(result!.storyClusters[1].summary).toBeUndefined()
  })

  it('maps article rows from slim raw_json and body', async () => {
    const result = await getHomepageDataFromDb()
    const article = result!.storyClusters[0].articles![0]

    expect(article.id).toBe('ev-1')
    expect(article.url).toBe('https://example.com/ev-1')
    expect(article.publishedAt).toBe('2026-08-30T08:00:00.000Z')
    expect(article.urlToImage).toBe('https://img.example/a.jpg')
    expect(article.imageWidth).toBe(1200)
    expect(article.imageHeight).toBe(630)
    expect(article.source).toEqual({ name: 'The Verge', url: 'https://www.theverge.com' })
    expect(article.category).toBe('Technology')

    // Description is the first ~300 chars of body
    expect(article.description!.length).toBe(300)
    expect(article.description!.endsWith('...')).toBe(true)
    expect(LONG_BODY.startsWith(article.description!.slice(0, -3))).toBe(true)
  })

  it('falls back to articles.source when raw_json is missing', async () => {
    const result = await getHomepageDataFromDb()
    const article = result!.storyClusters[0].articles![1]

    expect(article.source).toEqual({ name: 'reuters', url: '' })
    expect(article.urlToImage).toBe('')
    expect(article.imageWidth).toBeUndefined()
    expect(article.description).toBe('Short body.')
  })

  it('returns unclustered recent articles alongside clusters', async () => {
    const result = await getHomepageDataFromDb()

    expect(result!.unclusteredArticles.map((a) => a.id)).toEqual(['ev-9'])
    expect(result!.unclusteredArticles[0].source.name).toBe('Ars Technica')
  })

  it('orders topics by trending entity article count, keeping the full taxonomy', async () => {
    const result = await getHomepageDataFromDb()

    expect(result!.topics.slice(0, 3)).toEqual(['Artificial Intelligence', 'World', 'Crypto'])
    expect([...result!.topics].sort()).toEqual(Object.keys(TOPIC_KEYWORDS).sort())
  })

  it('falls back to the predefined topic list when no entities exist', async () => {
    entityRows = []

    const result = await getHomepageDataFromDb()

    expect(result!.topics).toEqual(Object.keys(TOPIC_KEYWORDS))
  })

  it('uses max(last_seen_at) as lastUpdated', async () => {
    const result = await getHomepageDataFromDb()

    expect(result!.lastUpdated).toBe('2026-08-30T10:30:00.000Z')
  })

  it('returns null when the DB has no recent story clusters (UI renders clusters only)', async () => {
    clusterRows = []
    memberRows = []

    const result = await getHomepageDataFromDb()

    expect(result).toBeNull()
  })

  it('drops clusters whose members are missing', async () => {
    memberRows = memberRows.filter((row) => row.cluster_id !== 'st-1')

    const result = await getHomepageDataFromDb()

    expect(result!.storyClusters.map((c) => c.id)).toEqual(['st-2'])
  })
})

describe('stored short summaries', () => {
  it('passes the stored short summary through to the cluster', async () => {
    clusterRows[0].short_summary = 'Chip export rules tightened this week.'

    const result = await getHomepageDataFromDb()

    const story = result!.storyClusters.find((c) => c.id === 'st-2')!
    expect(story.shortSummary).toBe('Chip export rules tightened this week.')
  })

  it('selects short_summary via to_jsonb ->> and leaves shortSummary unset when the row has none', async () => {
    // Against a mock this only pins the query shape: to_jsonb(...) ->> yields
    // NULL rather than an error when migration 005 has not been applied.
    const result = await getHomepageDataFromDb()

    const query = (mockSql.mock.calls as unknown as [TemplateStringsArray][])
      .map(([strings]) => strings.join(' '))
      .find((q) => q.includes('FROM story_clusters') && q.includes('image_urls'))!
    expect(query).toContain("to_jsonb(story_clusters) ->> 'short_summary'")
    expect(result!.storyClusters.every((c) => c.shortSummary === undefined)).toBe(true)
  })
})

describe('category digest seeding', () => {
  const digest = { lede: 'Chips and money set the tone.', takeaways: ['Chips.', 'Money.'] }

  // "Today" for digests is the day of the newest data. These cases model a
  // healthy pipeline, where that is the current UTC day.
  beforeEach(() => {
    lastSeenRows = [{ last_updated: new Date().toISOString() }]
  })

  it("seeds the trending digest under the exact cache key CategorySummary's payload produces", async () => {
    digestRows = [{ category: 'trending', digest_date: TODAY_UTC, digest }]

    const result = await getHomepageDataFromDb()

    const payload = buildCategorySummaryPayload(
      "Today's top stories",
      result!.storyClusters,
      [],
      DIGEST_PAYLOAD_OPTIONS
    )
    expect(payload).not.toBeNull()
    expect(mockSeed).toHaveBeenCalledWith(
      getSummaryCacheKey('category', payload!.id),
      JSON.stringify(digest),
      3600
    )
  })

  it("serves the stored 'trending' digest as the default Summary of the Day", async () => {
    digestRows = [
      { category: 'Technology', digest_date: TODAY_UTC, digest: { lede: 'Tech.', takeaways: [] } },
      { category: 'trending', digest_date: TODAY_UTC, digest },
    ]

    const result = await getHomepageDataFromDb()

    expect(result!.dailyDigest).toBe(JSON.stringify(digest))
  })

  it('leaves dailyDigest unset when only topic digests exist', async () => {
    digestRows = [{ category: 'Technology', digest_date: TODAY_UTC, digest }]

    const result = await getHomepageDataFromDb()

    expect(result!.dailyDigest).toBeUndefined()
  })

  it("falls back to yesterday's digest when today's is missing", async () => {
    digestRows = [{ category: 'trending', digest_date: YESTERDAY_UTC, digest }]

    const result = await getHomepageDataFromDb()

    const payload = buildCategorySummaryPayload(
      "Today's top stories",
      result!.storyClusters,
      [],
      DIGEST_PAYLOAD_OPTIONS
    )
    expect(mockSeed).toHaveBeenCalledWith(
      getSummaryCacheKey('category', payload!.id),
      JSON.stringify(digest),
      3600
    )
  })

  it("prefers today's digest over yesterday's for the same category", async () => {
    const stale = { lede: 'Old news.', takeaways: [] }
    digestRows = [
      { category: 'trending', digest_date: YESTERDAY_UTC, digest: stale },
      { category: 'trending', digest_date: TODAY_UTC, digest },
    ]

    await getHomepageDataFromDb()

    const stored = mockSeed.mock.calls.map((call) => call[1])
    expect(stored).toContain(JSON.stringify(digest))
    expect(stored).not.toContain(JSON.stringify(stale))
  })

  it('seeds only through the if-absent write, never the generic cache', async () => {
    digestRows = [
      { category: 'trending', digest_date: TODAY_UTC, digest },
      { category: 'Technology', digest_date: TODAY_UTC, digest: { lede: 'Tech.', takeaways: [] } },
    ]

    await getHomepageDataFromDb()

    expect(mockSeed).toHaveBeenCalledTimes(2)
    const seededKeys = mockSeed.mock.calls.map((call) => call[0])
    expect(new Set(seededKeys).size).toBe(2)
    expect(mockGetCachedData).not.toHaveBeenCalled()
    expect(mockSetCachedData).not.toHaveBeenCalled()
  })

  it('a seed failure does not fail the homepage read', async () => {
    digestRows = [{ category: 'trending', digest_date: TODAY_UTC, digest }]
    mockSeed.mockRejectedValue(new Error('store down'))

    const result = await getHomepageDataFromDb()

    expect(result).not.toBeNull()
    expect(result!.dailyDigest).toBe(JSON.stringify(digest))
  })

  it('seeds topic digests against the topic-filtered clusters the client will request', async () => {
    digestRows = [{ category: 'Technology', digest_date: TODAY_UTC, digest }]

    const result = await getHomepageDataFromDb()

    const clusters = filterByTopic(result!.storyClusters, [], 'Technology').clusters
    expect(clusters.map((c) => c.id)).toEqual(['st-2'])
    const payload = buildCategorySummaryPayload('Technology', clusters, [], DIGEST_PAYLOAD_OPTIONS)
    expect(mockSeed).toHaveBeenCalledWith(
      getSummaryCacheKey('category', payload!.id),
      JSON.stringify(digest),
      3600
    )
  })
})

describe('mapArticleRow', () => {
  type Row = Parameters<typeof mapArticleRow>[0]
  const baseRow = (raw: unknown): Row => ({
    id: 'row-1',
    title: 'A video',
    url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    source: 'some-channel',
    category: 'AI',
    published_at: '2026-11-28T10:00:00.000Z',
    body: 'desc',
    raw_json: raw,
  })
  const videoRaw = {
    id: 'video-dQw4w9WgXcQ',
    urlToImage: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
    source: { name: 'Some Channel', url: 'https://www.youtube.com/channel/UCx' },
    category: 'AI',
    sourceType: 'video',
    videoId: 'dQw4w9WgXcQ',
  }

  it('maps stored sourceType and videoId back onto the article', () => {
    const article = mapArticleRow(baseRow(videoRaw))
    expect(article.sourceType).toBe('video')
    expect(article.videoId).toBe('dQw4w9WgXcQ')
    expect(article.urlToImage).toBe(videoRaw.urlToImage)
    expect(article.source.name).toBe('Some Channel')
  })

  it('accepts the rss source type', () => {
    expect(mapArticleRow(baseRow({ sourceType: 'rss' })).sourceType).toBe('rss')
  })

  it.each([
    ['unknown string', 'podcast'],
    ['wrong case', 'VIDEO'],
    ['number', 1],
    ['object', { type: 'video' }],
  ])('drops a sourceType that is a %s', (_label, value) => {
    const article = mapArticleRow(baseRow({ ...videoRaw, sourceType: value }))
    expect(article).not.toHaveProperty('sourceType')
    expect(article).not.toHaveProperty('videoId')
  })

  it.each([
    ['too short', 'dQw4w9WgXc'],
    ['too long', 'dQw4w9WgXcQx'],
    ['bad characters', 'dQw4w9<b>cQ'],
    ['a URL', 'https://evil.example/x'],
    ['whitespace padded', ' dQw4w9WgXcQ'],
    ['non-string', 12345678901],
  ])('drops a videoId that is %s', (_label, value) => {
    const article = mapArticleRow(baseRow({ ...videoRaw, videoId: value }))
    expect(article).not.toHaveProperty('videoId')
    expect(article.sourceType).toBe('video')
  })

  it('accepts an 11-character videoId using every allowed character class', () => {
    expect(mapArticleRow(baseRow({ ...videoRaw, videoId: 'aZ09_-aZ09_' })).videoId).toBe(
      'aZ09_-aZ09_'
    )
  })

  it.each([
    ['rss', 'rss'],
    ['missing', undefined],
    ['invalid', 'podcast'],
  ])('keeps videoId only on videos (sourceType %s drops it)', (_label, sourceType) => {
    const article = mapArticleRow(baseRow({ ...videoRaw, sourceType }))
    expect(article).not.toHaveProperty('videoId')
  })

  it('leaves RSS rows and pruned (null) raw_json without the video keys', () => {
    for (const raw of [{ urlToImage: 'https://example.com/i.jpg' }, null]) {
      const article = mapArticleRow(baseRow(raw))
      expect(article).not.toHaveProperty('sourceType')
      expect(article).not.toHaveProperty('videoId')
    }
  })
})

describe('mapTrendingTopics', () => {
  it('ranks entity-matched topics first but always returns the full taxonomy', () => {
    const topics = mapTrendingTopics(
      [
        { name: 'OpenAI', type: 'company', article_count: 2 },
        { name: 'Unmappable Thing', type: 'theme', article_count: 99 },
      ],
      1
    )
    expect(topics[0]).toBe('Artificial Intelligence')
    // Every taxonomy topic survives — the client hides the ones without
    // clusters, so dropping them here would delete working navigation.
    expect([...topics].sort()).toEqual(Object.keys(TOPIC_KEYWORDS).sort())
  })

  it('returns the full taxonomy when no entity matches any topic', () => {
    const topics = mapTrendingTopics([{ name: 'Zzz', type: 'theme', article_count: 5 }])
    expect([...topics].sort()).toEqual(Object.keys(TOPIC_KEYWORDS).sort())
  })
})

describe('topicForCategory', () => {
  it('maps feed categories onto the taxonomy topic the client requests', () => {
    // 'World News' is the largest DB category; the client's pill is 'World'.
    expect(topicForCategory('World News')).toBe('World')
    expect(topicForCategory('Environment')).toBe('Climate')
    expect(topicForCategory('US Politics')).toBe('US Politics')
    expect(topicForCategory('AI')).toBe('Artificial Intelligence')
    expect(topicForCategory('Nonsense Category')).toBeNull()
  })

  it('never returns a topic whose own filter would exclude the category', () => {
    // Round-trip invariant: seeding a digest under a topic whose filter drops
    // the category would describe a disjoint cluster set. 'Politics' is the
    // real-world offender — it is NOT included under the 'US Politics' pill.
    const categories = [
      'World News', 'US News', 'Sports', 'Business', 'Technology', 'Culture',
      'US Politics', 'Europe', 'Crypto', 'Politics', 'Finance', 'Science',
      'Health', 'Middle East', 'Africa', 'Analysis', 'Environment', 'AI',
    ]
    for (const category of categories) {
      const topic = topicForCategory(category)
      if (!topic) continue
      const cluster = {
        clusterTitle: 't',
        articleIds: ['a'],
        articles: [
          {
            id: 'a',
            title: 't',
            url: 'https://example.com/a',
            urlToImage: '',
            publishedAt: new Date().toISOString(),
            source: { name: 's', url: '' },
            category,
          },
        ],
      } as StoryCluster
      expect(filterByTopic([cluster], [], topic).clusters).toHaveLength(1)
    }
    expect(topicForCategory('Politics')).not.toBe('US Politics')
  })
})

describe('getMemoDbHomepage', () => {
  it('serves the memoized result without touching the DB', async () => {
    const memo = { storyClusters: [], unclusteredArticles: [], topics: [], lastUpdated: 'x' }
    mockGetCachedData.mockResolvedValueOnce({ builtAt: Date.now(), data: memo })

    const result = await getMemoDbHomepage()

    expect(result).toBe(memo)
    expect(mockSql).not.toHaveBeenCalled()
  })

  it('memoizes a fresh DB read for 5 minutes', async () => {
    const result = await getMemoDbHomepage()

    expect(result).not.toBeNull()
    expect(mockSetCachedData).toHaveBeenCalledWith(
      'homepage-db-result',
      { builtAt: expect.any(Number), data: result },
      300
    )
  })

  it('memoizes empty DB results as a sentinel and honors it on later reads', async () => {
    clusterRows = []
    memberRows = []

    const first = await getMemoDbHomepage()
    expect(first).toBeNull()
    expect(mockSetCachedData).toHaveBeenCalledWith(
      'homepage-db-result',
      { builtAt: expect.any(Number), data: null },
      300
    )

    mockGetCachedData.mockResolvedValueOnce({ builtAt: Date.now(), data: null })
    mockSql.mockClear()
    const second = await getMemoDbHomepage()
    expect(second).toBeNull()
    expect(mockSql).not.toHaveBeenCalled()
  })

  it('serves the last known good snapshot when the DB read fails', async () => {
    const snapshot = { storyClusters: [{ id: 'st-old' }], unclusteredArticles: [], topics: [], lastUpdated: 'x' }
    mockGetCachedData.mockImplementation(async (key: string) => {
      if (key === 'homepage-db-last-good') return snapshot
      return null
    })
    mockSql.mockRejectedValue(new Error('neon unreachable'))

    await expect(getMemoDbHomepage()).resolves.toBe(snapshot)
    // A failure must never be memoized, as empty or otherwise.
    expect(mockSetCachedData).not.toHaveBeenCalledWith('homepage-db-result', expect.anything(), 300)
  })

  it('rethrows when the DB fails and nothing cached exists', async () => {
    mockGetCachedData.mockResolvedValue(null)
    mockSql.mockRejectedValue(new Error('neon unreachable'))

    await expect(getMemoDbHomepage()).rejects.toThrow('neon unreachable')
  })

  it('concurrent memo misses share one DB build', async () => {
    const lastSeenQueries = () =>
      mockSql.mock.calls.filter(([strings]) =>
        (Array.isArray(strings) ? strings.join(' ') : String(strings)).includes('max(last_seen_at)')
      ).length

    const [a, b, c] = await Promise.all([
      getMemoDbHomepage(),
      getMemoDbHomepage(),
      getMemoDbHomepage(),
    ])

    expect(a).not.toBeNull()
    expect(b).toBe(a)
    expect(c).toBe(a)
    expect(lastSeenQueries()).toBe(1)

    // The next miss after the build settles starts a new one
    await getMemoDbHomepage()
    expect(lastSeenQueries()).toBe(2)
  })

  it('a failed shared build rejects every waiter and is not reused', async () => {
    mockSql.mockRejectedValueOnce(new Error('neon unreachable'))
    const results = await Promise.allSettled([getMemoDbHomepage(), getMemoDbHomepage()])
    expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected'])

    await expect(getMemoDbHomepage()).resolves.not.toBeNull()
  })

  describe('slow DB reads', () => {
    const lastSeenQueries = () =>
      mockSql.mock.calls.filter(([strings]) =>
        (Array.isArray(strings) ? strings.join(' ') : String(strings)).includes('max(last_seen_at)')
      ).length

    /** Holds the next DB query until release() is called. */
    function holdNextQuery() {
      let release: () => void = () => {}
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      const impl = mockSql.getMockImplementation()!
      mockSql.mockImplementationOnce(((...args: any[]) =>
        gate.then(() => (impl as any)(...args))) as any)
      return () => release()
    }

    const snapshot = { storyClusters: [], unclusteredArticles: [], topics: [], lastUpdated: 'x' }
    let memo: Map<string, unknown>

    beforeEach(() => {
      jest.useFakeTimers()
      memo = new Map<string, unknown>([['homepage-db-last-good', snapshot]])
      mockGetCachedData.mockImplementation(async (key: string) => memo.get(key) ?? null)
      mockSetCachedData.mockImplementation(async (key: string, value: unknown) => {
        memo.set(key, value)
      })
    })

    afterEach(() => {
      jest.useRealTimers()
    })

    it('times out into the last-good copy, and the late success still fills the memo', async () => {
      const release = holdNextQuery()

      const first = getMemoDbHomepage()
      await jest.advanceTimersByTimeAsync(DB_BUILD_TIMEOUT_MS)
      await expect(first).resolves.toBe(snapshot)
      expect(memo.has('homepage-db-result')).toBe(false)

      release()
      await jest.advanceTimersByTimeAsync(0)
      const filled = (memo.get('homepage-db-result') as { data: { storyClusters: unknown[] } }).data
      expect(filled).toBeTruthy()
      expect(filled.storyClusters.length).toBeGreaterThan(0)
      expect(memo.get('homepage-db-last-good')).toBe(filled)

      // The next request is a memo hit: no new queries
      mockSql.mockClear()
      await expect(getMemoDbHomepage()).resolves.toBe(filled)
      expect(mockSql).not.toHaveBeenCalled()
    })

    it('a request during the late read joins it and falls back at once', async () => {
      const release = holdNextQuery()

      const first = getMemoDbHomepage()
      await jest.advanceTimersByTimeAsync(DB_BUILD_TIMEOUT_MS)
      await expect(first).resolves.toBe(snapshot)

      // The read has already run its full timeout: no further 15 s wait
      let settled = false
      const second = getMemoDbHomepage().finally(() => {
        settled = true
      })
      await jest.advanceTimersByTimeAsync(0)
      expect(settled).toBe(true)
      await expect(second).resolves.toBe(snapshot)
      expect(lastSeenQueries()).toBe(1)

      release()
      await jest.advanceTimersByTimeAsync(0)
      expect(memo.has('homepage-db-result')).toBe(true)
      expect(lastSeenQueries()).toBe(1)
    })

    it('a request joining a slow read waits only the remainder of its timeout', async () => {
      const release = holdNextQuery()
      const first = getMemoDbHomepage()
      await jest.advanceTimersByTimeAsync(10_000)

      let settled = false
      const second = getMemoDbHomepage().finally(() => {
        settled = true
      })
      await jest.advanceTimersByTimeAsync(4_999)
      expect(settled).toBe(false)
      await jest.advanceTimersByTimeAsync(1)
      expect(settled).toBe(true)
      await expect(first).resolves.toBe(snapshot)
      await expect(second).resolves.toBe(snapshot)
      expect(lastSeenQueries()).toBe(1)
      release()
      await jest.advanceTimersByTimeAsync(0)
    })

    it('an abandoned read resolving late does not overwrite what a newer read stored', async () => {
      const releaseOld = holdNextQuery()
      const first = getMemoDbHomepage()
      await jest.advanceTimersByTimeAsync(DB_BUILD_TIMEOUT_MS)
      await first
      await jest.advanceTimersByTimeAsync(DB_READ_ABANDON_MS)

      // A newer read runs and stores real data
      const newer = await getMemoDbHomepage()
      expect(newer).not.toBeNull()
      expect((memo.get('homepage-db-result') as any).data).toBe(newer)

      // The abandoned read now finds an empty DB and resolves
      clusterRows = []
      memberRows = []
      releaseOld()
      await jest.advanceTimersByTimeAsync(0)
      expect((memo.get('homepage-db-result') as any).data).toBe(newer)
      expect(memo.get('homepage-db-last-good')).toBe(newer)
    })

    it('with no fallback, a slow read rejects the waiting request instead of hanging', async () => {
      memo.clear()
      const release = holdNextQuery()
      const pending = getMemoDbHomepage()
      const assertion = expect(pending).rejects.toThrow('timed out')
      await jest.advanceTimersByTimeAsync(DB_BUILD_TIMEOUT_MS)
      await assertion
      release()
      await jest.advanceTimersByTimeAsync(0)
      expect(memo.has('homepage-db-result')).toBe(true)
    })

    it('stops sharing a read that is still pending after the abandon window', async () => {
      const release = holdNextQuery()
      const first = getMemoDbHomepage()
      await jest.advanceTimersByTimeAsync(DB_BUILD_TIMEOUT_MS)
      await first
      await jest.advanceTimersByTimeAsync(DB_READ_ABANDON_MS)

      await expect(getMemoDbHomepage()).resolves.not.toBeNull()
      expect(lastSeenQueries()).toBe(2)
      release()
      await jest.advanceTimersByTimeAsync(0)
    })
  })

  it('refreshes the fallback snapshot at most hourly', async () => {
    // Marker present → the ~450KB snapshot is not rewritten on this memo miss.
    mockGetCachedData.mockImplementation(async (key: string) =>
      key === 'homepage-db-last-good-written' ? '1' : null
    )

    await getMemoDbHomepage()

    expect(mockSetCachedData).not.toHaveBeenCalledWith(
      'homepage-db-last-good',
      expect.anything(),
      expect.anything()
    )
  })
})

describe('getCachedDbHomepage (shared Next data cache)', () => {
  // Captured before any clearAllMocks: the wrapper is registered at import
  const registration = (unstable_cache as jest.Mock).mock.calls[0]
  const sqlReads = () =>
    mockSql.mock.calls.filter(([strings]) =>
      (Array.isArray(strings) ? strings.join(' ') : String(strings)).includes('max(last_seen_at)')
    ).length
  const ids = (data: unknown) =>
    (data as { storyClusters: { id: string }[] } | null | undefined)?.storyClusters.map((c) => c.id)
  const FRESH_IDS = ['st-2', 'st-1']
  const snapshot = (id: string) => ({
    storyClusters: [{ id, articles: [] }],
    unclusteredArticles: [],
    topics: [],
    lastUpdated: '2026-08-30T10:30:00.000Z',
  })
  /** Puts an entry in the fake data cache as if built (and stored) `ageMs` ago. */
  const seedEntry = (data: unknown, ageMs: number) => {
    fakeDataCache.entry = {
      body: JSON.stringify({ generatedAt: Date.now() - ageMs, data }),
      storedAt: Date.now() - ageMs,
    }
  }
  const settleBackground = async () => {
    await Promise.all(fakeDataCache.background.splice(0))
  }
  const MIN = 60_000
  let store: Map<string, unknown>

  beforeEach(() => {
    resetSharedHomepageCacheStateForTests()
    mockSharedCache.mockImplementation(fakeDataCacheImpl)
    fakeDataCache.entry = null
    fakeDataCache.background = []
    fakeDataCache.layerError = null
    fakeDataCache.writes = 0
    store = new Map()
    mockGetCachedData.mockImplementation(async (key: string) => store.get(key) ?? null)
    mockSetCachedData.mockImplementation(async (key: string, value: unknown) => {
      store.set(key, value)
    })
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  describe('registration', () => {
    it('wraps the build once with a 300 s revalidate and the homepage tag', () => {
      expect(registration).toBeDefined()
      expect(registration[1][0]).toBe('homepage-db-v1')
      expect(registration[2]).toEqual({
        revalidate: HOMEPAGE_CACHE_REVALIDATE_SECONDS,
        tags: [HOMEPAGE_CACHE_TAG],
      })
      expect(HOMEPAGE_CACHE_REVALIDATE_SECONDS).toBe(300)
      expect(HOMEPAGE_CACHE_TAG).toBe('homepage')
    })

    it('keys the entry by VERCEL_ENV and branch, so previews never share production’s entry', () => {
      const saved = { env: process.env.VERCEL_ENV, ref: process.env.VERCEL_GIT_COMMIT_REF }
      process.env.VERCEL_ENV = 'preview'
      process.env.VERCEL_GIT_COMMIT_REF = 'perf/page-cache'
      try {
        jest.isolateModules(() => {
          const { unstable_cache: isolated } = require('next/cache')
          require('../dbHomepage')
          const calls = (isolated as jest.Mock).mock.calls
          expect(calls[calls.length - 1][1]).toEqual(['homepage-db-v1', 'preview', 'perf/page-cache'])
        })
      } finally {
        if (saved.env === undefined) delete process.env.VERCEL_ENV
        else process.env.VERCEL_ENV = saved.env
        if (saved.ref === undefined) delete process.env.VERCEL_GIT_COMMIT_REF
        else process.env.VERCEL_GIT_COMMIT_REF = saved.ref
      }
    })
  })

  it('on a miss, stores a value stamped with generatedAt and serves its data', async () => {
    const before = Date.now()
    const result = await getCachedDbHomepage()
    expect(ids(result)).toEqual(FRESH_IDS)
    const stored = JSON.parse(fakeDataCache.entry!.body)
    expect(ids(stored.data)).toEqual(FRESH_IDS)
    expect(stored.generatedAt).toBeGreaterThanOrEqual(before)
    expect(stored.generatedAt).toBeLessThanOrEqual(Date.now())
  })

  it('serves a fresh shared entry without touching the DB', async () => {
    seedEntry(snapshot('st-shared'), MIN)
    expect(ids(await getCachedDbHomepage())).toEqual(['st-shared'])
    expect(mockSql).not.toHaveBeenCalled()
  })

  it('serves a stale entry at once and revalidates it in the background', async () => {
    seedEntry(snapshot('st-old'), 6 * MIN)
    expect(ids(await getCachedDbHomepage())).toEqual(['st-old'])
    await settleBackground()
    expect(ids(await getCachedDbHomepage())).toEqual(FRESH_IDS)
  })

  it('an empty rebuild keeps serving the previous entry, even with an empty memo', async () => {
    seedEntry(snapshot('st-old'), 6 * MIN)
    clusterRows = []
    expect(ids(await getCachedDbHomepage())).toEqual(['st-old'])
    await settleBackground()
    expect((store.get('homepage-db-result') as any).data).toBeNull()
    // The instance's memo now says empty; the good shared entry still wins
    expect(ids(await getCachedDbHomepage())).toEqual(['st-old'])
    expect(ids(JSON.parse(fakeDataCache.entry!.body).data)).toEqual(['st-old'])
  })

  it('with an empty memo and no shared entry, serves null without a DB read', async () => {
    store.set('homepage-db-result', { builtAt: Date.now() - 2 * MIN, data: null })
    await expect(getCachedDbHomepage()).resolves.toBeNull()
    expect(mockSql).not.toHaveBeenCalled()
    expect(fakeDataCache.writes).toBe(0)
  })

  describe('staleness cap', () => {
    it('a failed revalidation keeps the entry until the 30 min cap, then it is rebuilt', async () => {
      seedEntry(snapshot('st-stuck'), 6 * MIN)
      mockSql.mockRejectedValue(new Error('neon unreachable'))
      expect(ids(await getCachedDbHomepage())).toEqual(['st-stuck'])
      await settleBackground()
      expect(ids(JSON.parse(fakeDataCache.entry!.body).data)).toEqual(['st-stuck'])

      // The DB recovers, but the entry is still stuck and now past the cap
      if (originalSqlImpl) mockSql.mockImplementation(originalSqlImpl)
      seedEntry(snapshot('st-stuck'), HOMEPAGE_MAX_STALENESS_MS + MIN)
      expect(ids(await getCachedDbHomepage())).toEqual(FRESH_IDS)
    })

    it('past the cap with the DB down and no other copy, the over-age entry beats a blank page', async () => {
      seedEntry(snapshot('st-stuck'), HOMEPAGE_MAX_STALENESS_MS + MIN)
      mockSql.mockRejectedValue(new Error('neon unreachable'))
      expect(ids(await getCachedDbHomepage())).toEqual(['st-stuck'])
    })

    it('past the cap with an empty DB, still serves the entry, marked degraded', async () => {
      seedEntry(snapshot('st-stuck'), HOMEPAGE_MAX_STALENESS_MS + MIN)
      clusterRows = []
      const result = await getHomepageSnapshot()
      expect(ids(result.data)).toEqual(['st-stuck'])
      expect(result.degraded).toBe(true)
    })

    const at = (id: string, lastUpdated: string) => ({ ...snapshot(id), lastUpdated })

    it('past the cap with the DB down, the over-age entry beats an older last-good copy', async () => {
      store.set('homepage-db-last-good', at('st-last-good', '2026-11-29T09:00:00.000Z'))
      seedEntry(at('st-entry', '2026-11-29T09:50:00.000Z'), HOMEPAGE_MAX_STALENESS_MS + MIN)
      mockSql.mockRejectedValue(new Error('neon unreachable'))
      const result = await getHomepageSnapshot()
      expect(ids(result.data)).toEqual(['st-entry'])
      expect(result.degraded).toBe(true)
    })

    it('past the cap with the DB down, a newer last-good copy beats the over-age entry', async () => {
      store.set('homepage-db-last-good', at('st-last-good', '2026-11-29T10:30:00.000Z'))
      seedEntry(at('st-entry', '2026-11-29T09:50:00.000Z'), HOMEPAGE_MAX_STALENESS_MS + MIN)
      mockSql.mockRejectedValue(new Error('neon unreachable'))
      expect(ids((await getHomepageSnapshot()).data)).toEqual(['st-last-good'])
    })

    it('past the cap with the DB healthy, the rebuilt value is not degraded', async () => {
      seedEntry(snapshot('st-stuck'), HOMEPAGE_MAX_STALENESS_MS + MIN)
      const result = await getHomepageSnapshot()
      expect(ids(result.data)).toEqual(FRESH_IDS)
      expect(result.degraded).toBe(false)
    })
  })

  describe('failed builds', () => {
    it('a DB failure is never cached and rethrows when nothing else exists', async () => {
      mockSql.mockRejectedValue(new Error('neon unreachable'))
      await expect(getCachedDbHomepage()).rejects.toThrow('neon unreachable')
      expect(fakeDataCache.writes).toBe(0)
      expect(store.has('homepage-db-result')).toBe(false)
    })

    it('a DB failure serves the memo before last-good, without a second read', async () => {
      const memoData = snapshot('st-memo')
      store.set('homepage-db-result', { builtAt: Date.now() - 2 * MIN, data: memoData })
      store.set('homepage-db-last-good', snapshot('st-last-good'))
      mockSql.mockRejectedValue(new Error('neon unreachable'))
      expect(ids(await getCachedDbHomepage())).toEqual(['st-memo'])
      expect(sqlReads()).toBe(1)
    })

    it('a DB failure with no memo serves last-good, degraded, without a second read', async () => {
      store.set('homepage-db-last-good', snapshot('st-last-good'))
      mockSql.mockRejectedValue(new Error('neon unreachable'))
      const result = await getHomepageSnapshot()
      expect(ids(result.data)).toEqual(['st-last-good'])
      expect(result.degraded).toBe(true)
      expect(sqlReads()).toBe(1)
    })

    it('a fresh shared hit is not degraded', async () => {
      seedEntry(snapshot('st-shared'), MIN)
      await expect(getHomepageSnapshot()).resolves.toMatchObject({ degraded: false })
    })
  })

  describe('memo reuse inside the build', () => {
    it('reuses a memo younger than 60 s, stamped with its build time', async () => {
      const builtAt = Date.now() - 10_000
      store.set('homepage-db-result', { builtAt, data: snapshot('st-memo') })
      expect(ids(await getCachedDbHomepage())).toEqual(['st-memo'])
      expect(mockSql).not.toHaveBeenCalled()
      expect(JSON.parse(fakeDataCache.entry!.body).generatedAt).toBe(builtAt)
    })

    it('reads the DB when the memo is older than 60 s', async () => {
      store.set('homepage-db-result', { builtAt: Date.now() - 61_000, data: snapshot('st-memo') })
      expect(ids(await getCachedDbHomepage())).toEqual(FRESH_IDS)
      expect(sqlReads()).toBe(1)
    })

    it('a shared write that does not land costs one DB read, not one per request', async () => {
      mockSharedCache.mockImplementation(async (build: Build) => build()) // stores nothing
      await getCachedDbHomepage()
      await getCachedDbHomepage()
      await getCachedDbHomepage()
      expect(sqlReads()).toBe(1)
    })
  })

  describe('oversized values', () => {
    const hugeTitle = 'x'.repeat(HOMEPAGE_SHARED_CACHE_MAX_BYTES)

    beforeEach(() => {
      unclusteredRows = [{ ...unclusteredRows[0], title: hugeTitle }]
    })

    it('are not cached, are still served, bypass the shared cache afterwards and log once', async () => {
      const warn = console.warn as jest.Mock
      const first = await getCachedDbHomepage()
      expect(first?.unclusteredArticles[0].title).toBe(hugeTitle)
      expect(fakeDataCache.writes).toBe(0)

      mockSharedCache.mockClear()
      await expect(getCachedDbHomepage()).resolves.toBe(first)
      expect(mockSharedCache).not.toHaveBeenCalled()
      expect(warn.mock.calls.filter(([m]) => String(m).includes('bytes (limit'))).toHaveLength(1)
    })

    it('do not let an older shared entry flap back in after the bypass ends', async () => {
      jest.useFakeTimers({ now: Date.now() })
      seedEntry(snapshot('st-old'), 6 * MIN)
      // Stale hit: the old entry once, while the background build finds it oversized
      expect(ids(await getCachedDbHomepage())).toEqual(['st-old'])
      await settleBackground()
      // Bypass: the memory path serves the new value
      expect((await getCachedDbHomepage())?.unclusteredArticles[0].title).toBe(hugeTitle)

      // The bypass and the memo both expire; the old entry is still under the cap
      jest.setSystemTime(Date.now() + 6 * MIN)
      store.delete('homepage-db-result')
      const later = await getCachedDbHomepage()
      expect(later?.unclusteredArticles[0].title).toBe(hugeTitle)
      await settleBackground()
    })

    it('a value under the threshold is cached normally', async () => {
      unclusteredRows = []
      await getCachedDbHomepage()
      expect(fakeDataCache.writes).toBe(1)
    })
  })

  it('past the revalidate window, serves a memo newer than the shared entry', async () => {
    seedEntry(snapshot('st-old'), 10 * MIN)
    store.set('homepage-db-result', { builtAt: Date.now() - 2 * MIN, data: snapshot('st-memo') })
    expect(ids(await getCachedDbHomepage())).toEqual(['st-memo'])
    await settleBackground()
  })

  describe('last-good from shared hits', () => {
    it('writes the last-good copy on a valid shared hit', async () => {
      seedEntry(snapshot('st-shared'), MIN)
      await getCachedDbHomepage()
      expect(ids(store.get('homepage-db-last-good') as any)).toEqual(['st-shared'])
      expect(store.get('homepage-db-last-good-written')).toBe('1')
    })

    it('is throttled by the hourly marker', async () => {
      seedEntry(snapshot('st-shared'), MIN)
      store.set('homepage-db-last-good-written', '1')
      await getCachedDbHomepage()
      expect(store.has('homepage-db-last-good')).toBe(false)
    })
  })

  it('falls back to the memory path when the cache layer itself fails', async () => {
    fakeDataCache.layerError = new Error('Invariant: incrementalCache missing')
    expect(ids(await getCachedDbHomepage())).toEqual(FRESH_IDS)
  })
})
