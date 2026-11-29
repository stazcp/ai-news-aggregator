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

  it('serves the shared DB snapshot with its age', async () => {
    const lastUpdated = new Date(Date.now() - 30 * 60 * 1000).toISOString()
    mockGetHomepageSnapshot.mockResolvedValue({
      data: {
        storyClusters: [{ id: 'st-1' } as any],
        unclusteredArticles: [],
        topics: [],
        lastUpdated,
      } as any,
      degraded: false,
    })

    const response = await GET()
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.storyClusters).toEqual([{ id: 'st-1' }])
    expect(body.fromCache).toBe(true)
    expect(body.cacheAge).toBe(30)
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
