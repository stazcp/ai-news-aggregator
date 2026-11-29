/**
 * @jest-environment jsdom
 */
import React from 'react'
import { render, screen, waitFor } from '@testing-library/react'
import HomeClient from '../HomeClient'
import QueryProvider from '@/components/QueryProvider'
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
let mockQueryOverride: Record<string, unknown> | null = null
let mockUseRealHook = false
jest.mock('@/hooks/useHomepageData', () => ({
  useHomepageData: (initialData: any) =>
    mockUseRealHook
      ? jest.requireActual('@/hooks/useHomepageData').useHomepageData(initialData)
      : {
    data: initialData,
    isLoading: false,
    error: null,
    isFetching: false,
    failureReason: null,
    ...mockQueryOverride,
  },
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

describe('HomeClient while the server has no snapshot', () => {
  afterEach(() => {
    mockQueryOverride = null
  })

  it('after a 503, shows a not-ready line with a reload button over the skeleton', () => {
    mockQueryOverride = { data: undefined, isLoading: true, failureReason: { status: 503 } }
    render(<HomeClient />)
    expect(screen.getByText('News is not ready yet, retrying…')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy()
  })

  it('shows only the skeleton before any failure', () => {
    mockQueryOverride = { data: undefined, isLoading: true, failureReason: null }
    render(<HomeClient />)
    expect(screen.queryByText('News is not ready yet, retrying…')).toBeNull()
  })
})

describe('HomeClient under the real QueryProvider', () => {
  const originalFetch = global.fetch
  const response = (status: number, body: unknown, headers: Record<string, string> = {}) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => headers[name] ?? null },
    json: async () => body,
  })

  beforeEach(() => {
    mockUseRealHook = true
    jest.spyOn(console, 'log').mockImplementation(() => {})
    jest.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    mockUseRealHook = false
    global.fetch = originalFetch
    jest.restoreAllMocks()
  })

  it('shows the not-ready line after a 503 and drops it when data arrives', async () => {
    let releaseSecond: () => void = () => {}
    const second = new Promise<void>((resolve) => {
      releaseSecond = resolve
    })
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce(response(503, { error: 'not ready' }, { 'Retry-After': '0' }))
      .mockImplementationOnce(() => second.then(() => response(200, { ...data, fromCache: true })))
    mockListProps.length = 0

    render(
      <QueryProvider>
        <HomeClient />
      </QueryProvider>
    )

    expect(await screen.findByText('News is not ready yet, retrying…')).toBeTruthy()
    releaseSecond()
    await waitFor(() =>
      expect(screen.queryByText('News is not ready yet, retrying…')).toBeNull()
    )
    expect(mockListProps.at(-1)?.storyClusters).toEqual(data.storyClusters)
    expect(global.fetch).toHaveBeenCalledTimes(2)
  })
  it('a healthy load with server data neither refetches nor flashes the updating indicator', async () => {
    global.fetch = jest.fn()
    render(
      <QueryProvider>
        <HomeClient initialData={{ ...data, fromCache: true }} />
      </QueryProvider>
    )
    await waitFor(() => expect(mockListProps.at(-1)?.storyClusters).toBeDefined())
    expect(screen.queryByText('Updating content...')).toBeNull()
    expect(global.fetch).not.toHaveBeenCalled()
  })
})
