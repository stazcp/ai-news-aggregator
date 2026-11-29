jest.mock('@/lib/cache', () => ({
  getCachedData: jest.fn(),
  setCachedData: jest.fn(),
}))
jest.mock('@/lib/news/newsService', () => ({ fetchAllNews: jest.fn() }))
jest.mock('@/lib/config/projectState', () => ({ isProjectPaused: jest.fn(() => false) }))

import { GET } from '../route'
import { getCachedData, setCachedData } from '@/lib/cache'
import { fetchAllNews } from '@/lib/news/newsService'

const articles = [
  { id: '1', category: 'Technology' },
  { id: '2', category: 'Business' },
  { id: '3', category: 'Technology' },
]

describe('/api/news', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(fetchAllNews as jest.Mock).mockResolvedValue(articles)
  })

  it('caches the full feed under one key whatever the query', async () => {
    ;(getCachedData as jest.Mock).mockResolvedValue(null)
    for (const query of ['', '?category=Technology', '?page=7&limit=3', '?category=x&page=999']) {
      await GET(new Request(`http://localhost/api/news${query}`))
    }
    const keys = new Set((setCachedData as jest.Mock).mock.calls.map(([key]) => key))
    expect(keys).toEqual(new Set(['news-route-all']))
    expect((getCachedData as jest.Mock).mock.calls.every(([key]) => key === 'news-route-all')).toBe(
      true
    )
    // The cached value is the unfiltered feed
    expect((setCachedData as jest.Mock).mock.calls[0][1]).toBe(articles)
  })

  it('filters and paginates from the cached feed', async () => {
    ;(getCachedData as jest.Mock).mockResolvedValue(articles)
    const res = await GET(new Request('http://localhost/api/news?category=Technology&limit=1&page=2'))
    const data = await res.json()
    expect(fetchAllNews).not.toHaveBeenCalled()
    expect(data).toEqual({
      articles: [{ id: '3', category: 'Technology' }],
      totalResults: 2,
      page: 2,
      totalPages: 2,
    })
  })
})
