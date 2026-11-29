/**
 * @jest-environment jsdom
 */
import React from 'react'
import { render, waitFor } from '@testing-library/react'
import HomeClient from '../HomeClient'
import { filterByTopic } from '@/lib/utils'
import type { StoryCluster } from '@/types'

const mockCategoryProps: any[] = []
const mockHeaderProps: any[] = []
const mockListProps: any[] = []

jest.mock('@/components/Summary/CategorySummary', () => ({
  __esModule: true,
  default: (props: any) => {
    mockCategoryProps.push(props)
    return null
  },
}))
jest.mock('../HomeHeader', () => ({
  __esModule: true,
  default: (props: any) => {
    mockHeaderProps.push(props)
    return null
  },
}))
jest.mock('@/components/NewsList', () => ({
  __esModule: true,
  default: (props: any) => {
    mockListProps.push(props)
    return null
  },
}))
jest.mock('@/components/RefreshStatusBar', () => ({ __esModule: true, default: () => null }))
jest.mock('@/hooks/use-refresh-status', () => ({ useRefreshIndicator: () => ({}) }))
jest.mock('@/hooks/useHomepageData', () => ({
  useHomepageData: (initialData: unknown) => ({
    data: initialData,
    isLoading: false,
    error: null,
    isFetching: false,
  }),
}))

function cluster(id: string, category: string): StoryCluster {
  return {
    id,
    clusterTitle: `Story ${id}`,
    articleIds: [`${id}-a`],
    articles: [
      {
        id: `${id}-a`,
        title: `Headline ${id}`,
        url: `https://example.com/${id}`,
        urlToImage: '',
        publishedAt: '2026-11-28T10:00:00.000Z',
        source: { name: 'Reuters', url: '' },
        category,
      },
    ],
  }
}

const data = {
  storyClusters: [
    cluster('st-1', 'AI'),
    cluster('st-2', 'Artificial Intelligence'),
    cluster('st-3', 'Technology'),
  ],
  unclusteredArticles: [],
  rateLimitMessage: null,
  topics: [],
  lastUpdated: '2026-11-28T12:00:00.000Z',
} as any

describe('HomeClient topic', () => {
  beforeEach(() => {
    mockCategoryProps.length = 0
    mockHeaderProps.length = 0
    mockListProps.length = 0
  })

  it.each([
    ['AI', 'Artificial Intelligence'],
    ['technology', 'Technology'],
  ])('maps ?topic=%s to %s for the list, header and summary', async (raw, canonical) => {
    window.history.pushState({}, '', `/?topic=${encodeURIComponent(raw)}`)
    render(<HomeClient initialData={data} />)
    await waitFor(() => expect(mockCategoryProps.at(-1)?.topic).toBe(canonical))
    const expected = filterByTopic(data.storyClusters, [], canonical).clusters
    expect(mockCategoryProps.at(-1).clusters).toEqual(expected)
    expect(mockListProps.at(-1).storyClusters).toEqual(expected)
    expect(mockHeaderProps.at(-1).activeTopic).toBe(canonical)
    window.history.pushState({}, '', '/')
  })
})
