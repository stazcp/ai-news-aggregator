jest.mock('@/lib/cache', () => ({
  getCachedData: jest.fn(async () => null),
  setCachedData: jest.fn(),
}))

jest.mock('@/lib/homepage/dbHomepage', () => ({
  getCachedDbHomepage: jest.fn(),
}))

import { getCachedData } from '@/lib/cache'
import { getCachedDbHomepage } from '@/lib/homepage/dbHomepage'
import { buildCategorySummaryPayload, filterByTopic } from '@/lib/utils'
import {
  CATEGORY_CONTENT_MAX_CHARS,
  CLUSTER_SOURCE_ARTICLES,
  SOURCE_TITLE_MAX_CHARS,
  SOURCE_URL_MAX_CHARS,
  SnapshotUnavailableError,
  loadServedSnapshot,
  resolveCategorySource,
  resolveClusterSource,
} from '../summarySources'
import type { HomepageData } from '@/lib/homepage/types'
import type { Article, StoryCluster } from '@/types'

const mockGetCachedData = getCachedData as jest.Mock
const mockGetCachedDbHomepage = getCachedDbHomepage as jest.Mock

beforeEach(() => {
  mockGetCachedData.mockReset().mockResolvedValue(null)
  mockGetCachedDbHomepage.mockReset()
  jest.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => jest.restoreAllMocks())

function article(id: string, category: string, overrides: Partial<Article> = {}): Article {
  return {
    id,
    title: `Headline ${id}`,
    description: `Description ${id}`,
    url: `https://example.com/${id}`,
    urlToImage: '',
    publishedAt: '2026-11-28T10:00:00.000Z',
    source: { name: 'Reuters', url: '' },
    category,
    ...overrides,
  }
}

function snapshot(): HomepageData {
  const clusters: StoryCluster[] = [
    ['st-1', 'Technology', 3],
    ['st-2', 'Business', 2],
    ['st-3', 'Technology', 12],
    ['st-4', 'World News', 1],
    ['st-5', 'Technology', 2],
    ['st-6', 'Technology', 4],
    ['st-7', 'AI', 2],
    ['st-8', 'Artificial Intelligence', 3],
  ].map(([id, category, count]) => {
    const articles = Array.from({ length: count as number }, (_, i) =>
      article(`${id}-a${i}`, category as string)
    )
    return {
      id: id as string,
      clusterTitle: `Story ${id}`,
      articleIds: articles.map((a) => a.id),
      articles,
      summary: id === 'st-2' ? 'Business summary cue.' : undefined,
    }
  })
  return {
    storyClusters: clusters,
    unclusteredArticles: [],
    rateLimitMessage: null,
    topics: [],
    lastUpdated: '2026-11-28T12:00:00.000Z',
  }
}

describe('resolveCategorySource', () => {
  it.each([
    ['', "Today's top stories"],
    ['Technology', 'Technology'],
    ['World', 'World'],
  ])('computes the payload id dbHomepage seeds digests under (topic %p)', (topic, label) => {
    const data = snapshot()
    const clusters = topic
      ? filterByTopic(data.storyClusters, [], topic).clusters
      : data.storyClusters
    // The options seedCategoryDigestCaches uses
    const seeded = buildCategorySummaryPayload(label, clusters, [], {
      maxClusters: 4,
      maxArticlesPerCluster: 2,
      maxStandaloneArticles: 0,
    })!
    expect(resolveCategorySource(data, topic)!.id).toBe(seeded.id)
  })

  it('returns null for a topic with no stories', () => {
    expect(resolveCategorySource(snapshot(), 'Health')).toBeNull()
  })

  it('caps the content', () => {
    const data = snapshot()
    data.storyClusters[0].clusterTitle = 'T'.repeat(10_000)
    const source = resolveCategorySource(data, '')!
    expect(source.content.length).toBe(CATEGORY_CONTENT_MAX_CHARS)
  })

  it('uses the stored daily digest only for the whole-day view', () => {
    const digest = JSON.stringify({ lede: 'Stored.', takeaways: [] })
    const data = { ...snapshot(), dailyDigest: digest }
    expect(resolveCategorySource(data, '')!.storedDigest).toBe(digest)
    expect(resolveCategorySource(data, 'Technology')!.storedDigest).toBeUndefined()
  })
})

describe('resolveClusterSource', () => {
  it('resolves a story by id with its full member count', () => {
    const source = resolveClusterSource(snapshot(), 'st-3')!
    expect(source.clusterId).toBe('st-3')
    expect(source.memberCount).toBe(12)
  })

  it('keeps the first 8 articles and clips title and url', () => {
    const data = snapshot()
    const members = data.storyClusters[2].articles!
    members[0] = {
      ...members[0],
      title: 'x'.repeat(5000),
      url: `https://example.com/${'p'.repeat(5000)}`,
      source: { name: 'n'.repeat(5000), url: '' },
    }
    const source = resolveClusterSource(data, 'st-3')!
    expect(source.articles).toHaveLength(CLUSTER_SOURCE_ARTICLES)
    expect(source.articles.map((a) => a.id)).toEqual(members.slice(0, 8).map((a) => a.id))
    expect(source.articles[0].title).toHaveLength(SOURCE_TITLE_MAX_CHARS)
    expect(source.articles[0].url).toHaveLength(SOURCE_URL_MAX_CHARS)
    expect(source.articles[0].source.name.length).toBeLessThanOrEqual(100)
  })

  it('returns null for an unknown id and exposes a usable stored summary', () => {
    const data = snapshot()
    expect(resolveClusterSource(data, 'st-404')).toBeNull()
    data.storyClusters[0].summary = 'A usable stored summary.'
    expect(resolveClusterSource(data, 'st-1')!.storedSummary).toBe('A usable stored summary.')
    data.storyClusters[0].summary = 'Headline one • Headline two'
    expect(resolveClusterSource(data, 'st-1')!.storedSummary).toBeUndefined()
  })
})

describe('loadServedSnapshot', () => {
  it('serves the shared DB snapshot the page serves, never the legacy cache entry', async () => {
    const db = snapshot()
    mockGetCachedDbHomepage.mockResolvedValue(db)
    expect(await loadServedSnapshot()).toBe(db)

    mockGetCachedDbHomepage.mockResolvedValue(null)
    mockGetCachedData.mockResolvedValue(snapshot())
    expect(await loadServedSnapshot()).toBeNull()
    expect(mockGetCachedData).not.toHaveBeenCalledWith('homepage-result')
  })

  it('returns null when nothing is served and throws when the DB failed', async () => {
    mockGetCachedDbHomepage.mockResolvedValue(null)
    expect(await loadServedSnapshot()).toBeNull()
    mockGetCachedDbHomepage.mockRejectedValue(new Error('db down'))
    await expect(loadServedSnapshot()).rejects.toBeInstanceOf(SnapshotUnavailableError)
  })
})
