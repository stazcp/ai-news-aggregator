jest.mock('../../../../lib/cache', () => ({
  getCachedData: jest.fn(),
}))

// These cases exercise the legacy cache path. Unmocked, the DB path consumed
// the queued getCachedData values as its own memo (and read DATABASE_URL).
jest.mock('../../../../lib/homepage/dbHomepage', () => ({
  getCachedDbHomepage: jest.fn().mockResolvedValue(null),
}))

jest.mock('../../../../lib/homepage/backgroundRefresh', () => ({
  refreshCacheInBackground: jest.fn().mockResolvedValue(undefined),
  tryAcquireGenerationLock: jest.fn().mockResolvedValue(false),
}))

jest.mock('../../../../lib/homepage/homepageGenerator', () => ({
  generateFreshHomepage: jest.fn(),
}))

import { GET } from '../route'
import { getCachedData } from '../../../../lib/cache'
import { getCachedDbHomepage } from '../../../../lib/homepage/dbHomepage'
import {
  refreshCacheInBackground,
  tryAcquireGenerationLock,
} from '../../../../lib/homepage/backgroundRefresh'
import { generateFreshHomepage } from '../../../../lib/homepage/homepageGenerator'

const mockGetCachedData = getCachedData as jest.MockedFunction<typeof getCachedData>
const mockRefreshCacheInBackground = refreshCacheInBackground as jest.MockedFunction<
  typeof refreshCacheInBackground
>

describe('/api/homepage', () => {
  const originalEnv = process.env

  beforeEach(() => {
    jest.resetAllMocks()
    process.env = { ...originalEnv }
    delete process.env.HOMEPAGE_REFRESH_MODE
    mockRefreshCacheInBackground.mockResolvedValue()
    ;(tryAcquireGenerationLock as jest.Mock).mockResolvedValue(false)
    ;(getCachedDbHomepage as jest.Mock).mockResolvedValue(null)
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

  it('serves cached homepage data without triggering refresh by default', async () => {
    mockGetCachedData.mockResolvedValueOnce({
      storyClusters: [],
      unclusteredArticles: [],
      rateLimitMessage: null,
      topics: [],
      lastUpdated: new Date(Date.now() - 8 * 60 * 60 * 1000).toISOString(),
    })

    const response = await GET()
    const data = await response.json()

    expect(response.status).toBe(200)
    expect(data.fromCache).toBe(true)
    expect(mockRefreshCacheInBackground).not.toHaveBeenCalled()
  })

  it('triggers refresh for stale cache in request-refresh mode', async () => {
    process.env.HOMEPAGE_REFRESH_MODE = 'request-refresh'
    mockGetCachedData.mockResolvedValueOnce({
      storyClusters: [],
      unclusteredArticles: [],
      rateLimitMessage: null,
      topics: [],
      lastUpdated: new Date(Date.now() - 8 * 60 * 60 * 1000).toISOString(),
    })

    const response = await GET()

    expect(response.status).toBe(200)
    expect(mockRefreshCacheInBackground).toHaveBeenCalledTimes(1)
  })

  it('returns 503 on cache miss instead of generating homepage data by default', async () => {
    mockGetCachedData.mockResolvedValueOnce(null).mockResolvedValueOnce(null)

    const response = await GET()
    const data = await response.json()

    expect(response.status).toBe(503)
    expect(data.error).toContain('cron-only')
    expect(mockRefreshCacheInBackground).not.toHaveBeenCalled()
  })

  it('preserves refresh-in-progress response on cache miss', async () => {
    mockGetCachedData
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ stage: 'Generating AI summaries...', progress: 50 })

    const response = await GET()
    const data = await response.json()

    expect(response.status).toBe(503)
    expect(data.refreshing).toBe(true)
  })

  describe('request-generate on a cache miss', () => {
    const fresh = {
      storyClusters: [],
      unclusteredArticles: [],
      rateLimitMessage: null,
      topics: [],
      lastUpdated: new Date().toISOString(),
    }

    beforeEach(() => {
      process.env.HOMEPAGE_REFRESH_MODE = 'request-generate'
      mockGetCachedData.mockResolvedValue(null)
      ;(generateFreshHomepage as jest.Mock).mockResolvedValue(fresh)
    })

    it('generates only after taking the cross-instance lock', async () => {
      ;(tryAcquireGenerationLock as jest.Mock).mockResolvedValue(true)
      const response = await GET()
      expect(response.status).toBe(200)
      expect(tryAcquireGenerationLock).toHaveBeenCalledTimes(1)
      expect(generateFreshHomepage).toHaveBeenCalledTimes(1)
    })

    it('does not generate when the lock is held elsewhere or the store errors', async () => {
      // tryAcquireGenerationLock maps a store error to false
      ;(tryAcquireGenerationLock as jest.Mock).mockResolvedValue(false)
      const response = await GET()
      const data = await response.json()
      expect(response.status).toBe(503)
      expect(data.refreshing).toBe(true)
      expect(response.headers.get('Retry-After')).toBe('30')
      expect(generateFreshHomepage).not.toHaveBeenCalled()
    })

    it('cron-only never asks for the lock', async () => {
      process.env.HOMEPAGE_REFRESH_MODE = 'cron-only'
      const response = await GET()
      expect(response.status).toBe(503)
      expect(tryAcquireGenerationLock).not.toHaveBeenCalled()
      expect(generateFreshHomepage).not.toHaveBeenCalled()
    })
  })
})
