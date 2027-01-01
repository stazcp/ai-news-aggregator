jest.mock('../../../../lib/homepage/dbHomepage', () => ({
  getHomepageSnapshot: jest.fn(),
}))
jest.mock('../../../../lib/cache', () => ({
  getCachedData: jest.fn(),
}))

import { GET } from '../route'
import { getCachedData } from '../../../../lib/cache'
import { getHomepageSnapshot } from '../../../../lib/homepage/dbHomepage'

const mockGetHomepageSnapshot = getHomepageSnapshot as jest.MockedFunction<
  typeof getHomepageSnapshot
>
const OK_CACHE_CONTROL = 'public, max-age=0, must-revalidate, s-maxage=60, stale-while-revalidate=300'

describe('/api/homepage', () => {
  const originalEnv = process.env

  beforeEach(() => {
    jest.resetAllMocks()
    process.env = { ...originalEnv }
    jest.spyOn(console, 'log').mockImplementation(() => {})
    jest.spyOn(console, 'warn').mockImplementation(() => {})
    jest.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  afterAll(() => {
    process.env = originalEnv
  })

  it('serves the slim front page, without excerpts or unshown articles', async () => {
    mockGetHomepageSnapshot.mockResolvedValue({
      data: {
        storyClusters: [
          {
            id: 'st-1',
            clusterTitle: 'Storm hits the coast',
            articleIds: ['a1'],
            articles: [
              {
                id: 'a1',
                title: 'Storm makes landfall',
                description: 'EXCERPT',
                url: 'https://example.com/a1',
                urlToImage: '',
                publishedAt: '2026-12-30T10:00:00.000Z',
                source: { name: 'Reuters', url: '' },
                category: 'World News',
              },
            ],
          },
        ],
        unclusteredArticles: [{ id: 'u1', title: 'UNSHOWN' }],
        rateLimitMessage: null,
        topics: [],
        lastUpdated: '2026-12-30T11:00:00.000Z',
      } as any,
      degraded: false,
    })

    const response = await GET()
    const text = await response.text()
    const body = JSON.parse(text)

    expect(response.status).toBe(200)
    expect(body.stories.map((s: any) => s.id)).toEqual(['st-1'])
    expect(body.lastUpdated).toBe('2026-12-30T11:00:00.000Z')
    expect(text).not.toMatch(/EXCERPT|UNSHOWN/)
    expect(response.headers.get('Cache-Control')).toBe(OK_CACHE_CONTROL)
  })

  it('sends a degraded fallback copy with no-store', async () => {
    mockGetHomepageSnapshot.mockResolvedValue({
      data: { storyClusters: [{ id: 'st-old' }], unclusteredArticles: [], topics: [], lastUpdated: 'x' } as any,
      degraded: true,
    })
    const response = await GET()
    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
  })

  it('returns 503 with Retry-After when the DB holds no stories, never reading the legacy snapshot', async () => {
    mockGetHomepageSnapshot.mockResolvedValue({ data: null, degraded: false })

    const response = await GET()

    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('60')
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(getCachedData).not.toHaveBeenCalled()
  })

  it('returns 503 when the snapshot is unavailable', async () => {
    mockGetHomepageSnapshot.mockRejectedValue(new Error('neon unreachable'))

    const response = await GET()
    const body = await response.json()

    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('30')
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(body.error).not.toContain('neon')
  })

  it('returns 410 while the project is paused', async () => {
    process.env.PROJECT_PAUSED = 'true'
    const response = await GET()
    expect(response.status).toBe(410)
    expect(mockGetHomepageSnapshot).not.toHaveBeenCalled()
  })
})
