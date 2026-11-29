/**
 * @jest-environment jsdom
 */
import { createElement } from 'react'
import { render, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

jest.mock('@/lib/cache', () => ({
  getCachedData: jest.fn(async () => null),
  setCachedData: jest.fn(),
}))

jest.mock('@/lib/homepage/dbHomepage', () => ({
  getCachedDbHomepage: jest.fn(),
}))

jest.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
}))

import CategorySummary from '@/components/Summary/CategorySummary'
import ClusterSummary from '@/components/Summary/ClusterSummary'
import { getCachedData } from '@/lib/cache'
import { getCachedDbHomepage } from '@/lib/homepage/dbHomepage'
import { filterByTopic, topicForCategory } from '@/lib/utils'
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
import type { HomepageData } from '@/lib/homepage/homepageGenerator'
import type { Article, StoryCluster } from '@/types'

const mockGetCachedData = getCachedData as jest.Mock
const mockGetCachedDbHomepage = getCachedDbHomepage as jest.Mock

class VisibleObserver {
  constructor(private cb: IntersectionObserverCallback) {}
  observe(el: Element) {
    this.cb([{ isIntersecting: true, target: el } as IntersectionObserverEntry], this as any)
  }
  unobserve() {}
  disconnect() {}
}

const mockFetch = jest.fn()

beforeAll(() => {
  ;(global as any).IntersectionObserver = VisibleObserver
  global.fetch = mockFetch as unknown as typeof fetch
})

beforeEach(() => {
  mockFetch.mockReset()
  mockFetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({ summary: 'LIVE' }) })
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

function renderUi(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(createElement(QueryClientProvider, { client }, ui))
}

const sentBody = () => JSON.parse(mockFetch.mock.calls[0][1].body)

describe('resolveCategorySource', () => {
  it.each([[''], ['Technology'], ['World']])(
    'computes the same payload id the client sends (topic %p)',
    async (topic) => {
      const data = snapshot()
      const clusters = topic ? filterByTopic(data.storyClusters, [], topic).clusters : data.storyClusters
      renderUi(
        createElement(CategorySummary, {
          topic: topic || undefined,
          clusters,
          isSummaryOpen: true,
          onClose: () => {},
        })
      )
      await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1))
      const body = sentBody()
      expect(body).toEqual({ kind: 'category', topic, id: expect.any(String) })
      expect(resolveCategorySource(data, topic)!.id).toBe(body.id)
    }
  )

  it.each([['technology'], ['TECHNOLOGY'], ['world news'], ['World News'], ['AI'], ['ai']])(
    'matches the server id when the URL topic is %p',
    async (rawTopic) => {
      const data = snapshot()
      // HomeClient canonicalises the URL topic, then filters with it
      const canonical = topicForCategory(rawTopic)!
      const clusters = filterByTopic(data.storyClusters, [], canonical).clusters
      renderUi(
        createElement(CategorySummary, {
          topic: canonical,
          clusters,
          isSummaryOpen: true,
          onClose: () => {},
        })
      )
      await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1))
      const body = sentBody()
      expect(body.topic).toBe(canonical)
      expect(['Technology', 'World', 'Artificial Intelligence']).toContain(body.topic)
      expect(resolveCategorySource(data, body.topic)!.id).toBe(body.id)
    }
  )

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
  it('matches the id and member count the client sends', async () => {
    const data = snapshot()
    const cluster = data.storyClusters[2]
    renderUi(createElement(ClusterSummary, { cluster, eager: true }))
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1))
    const body = sentBody()
    expect(body).toEqual({ kind: 'cluster', id: 'st-3', n: 12 })
    const source = resolveClusterSource(data, body.id)!
    expect(source.clusterId).toBe(body.id)
    expect(source.memberCount).toBe(body.n)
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
  it('prefers the DB snapshot, then the legacy cache entry', async () => {
    const db = snapshot()
    mockGetCachedDbHomepage.mockResolvedValue(db)
    expect(await loadServedSnapshot()).toBe(db)

    const legacy = snapshot()
    mockGetCachedDbHomepage.mockResolvedValue(null)
    mockGetCachedData.mockResolvedValue(legacy)
    expect(await loadServedSnapshot()).toBe(legacy)
    expect(mockGetCachedData).toHaveBeenCalledWith('homepage-result')
  })

  it('returns null when nothing is served and throws when the DB failed', async () => {
    mockGetCachedDbHomepage.mockResolvedValue(null)
    expect(await loadServedSnapshot()).toBeNull()
    mockGetCachedDbHomepage.mockRejectedValue(new Error('db down'))
    await expect(loadServedSnapshot()).rejects.toBeInstanceOf(SnapshotUnavailableError)
  })
})
