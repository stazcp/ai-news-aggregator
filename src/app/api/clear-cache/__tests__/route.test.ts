import { NextRequest } from 'next/server'
import { POST, GET } from '../route'

jest.mock('../../../../lib/cache', () => ({
  clearCache: jest.fn(),
  clearCacheByPattern: jest.fn().mockReturnValue(5),
  clearCacheAll: jest.fn().mockResolvedValue({ memory: 10, shared: 3 }),
}))

jest.mock('next/cache', () => ({
  revalidateTag: jest.fn(),
}))

import { clearCache, clearCacheByPattern, clearCacheAll } from '../../../../lib/cache'
import { revalidateTag } from 'next/cache'
const mockRevalidateTag = revalidateTag as jest.MockedFunction<typeof revalidateTag>
const mockClearCache = clearCache as jest.MockedFunction<typeof clearCache>
const mockClearCacheByPattern = clearCacheByPattern as jest.MockedFunction<
  typeof clearCacheByPattern
>
const mockClearCacheAll = clearCacheAll as jest.MockedFunction<typeof clearCacheAll>

function createRequest(body: any = {}, method = 'POST') {
  return new NextRequest('http://localhost:3000/api/clear-cache', {
    method,
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json' },
  })
}

const NOT_CONFIGURED =
  'CACHE_CLEAR_TOKEN environment variable is not configured. Cache clearing is disabled.'
const TOKEN_REQUIRED = 'Token is required for cache clearing.'

const expectNothingCleared = () => {
  expect(mockClearCache).not.toHaveBeenCalled()
  expect(mockClearCacheByPattern).not.toHaveBeenCalled()
  expect(mockClearCacheAll).not.toHaveBeenCalled()
  expect(mockRevalidateTag).not.toHaveBeenCalled()
}

describe('/api/clear-cache', () => {
  const originalEnv = process.env

  beforeEach(() => {
    jest.resetAllMocks()
    mockClearCacheByPattern.mockReturnValue(5)
    mockClearCacheAll.mockResolvedValue({ memory: 10, shared: 3 })
    process.env = { ...originalEnv }
    // None of these decide anything any more
    delete process.env.UPSTASH_REDIS_REST_URL
    delete process.env.KV_REST_API_URL
    delete process.env.CACHE_CLEAR_TOKEN
  })

  afterAll(() => {
    process.env = originalEnv
  })

  describe('with a token configured and supplied', () => {
    beforeEach(() => {
      process.env.CACHE_CLEAR_TOKEN = 'secret-token'
    })

    it('clears memory with no other option', async () => {
      const response = await POST(createRequest({ token: 'secret-token' }))
      const data = await response.json()
      expect(response.status).toBe(200)
      expect(data.message).toBe('Memory cache cleared successfully')
      expect(mockClearCache).toHaveBeenCalledTimes(1)
    })

    it('clears by pattern', async () => {
      const response = await POST(createRequest({ pattern: 'news', token: 'secret-token' }))
      const data = await response.json()
      expect(response.status).toBe(200)
      expect(data.message).toBe('Cleared 5 cache entries matching pattern: news')
      expect(mockClearCacheByPattern).toHaveBeenCalledWith('news')
    })

    it('clears all and reports memory and shared counts', async () => {
      const response = await POST(createRequest({ all: true, token: 'secret-token' }))
      const data = await response.json()
      expect(response.status).toBe(200)
      expect(data.success).toBe(true)
      expect(data.message).toBe('Cleared cache: 10 memory entries, 3 shared summaries')
      expect(data.result).toEqual({ memory: 10, shared: 3 })
    })

    it.each([
      ['all', { all: true }],
      ['pattern', { pattern: 'news' }],
      ['memory only', {}],
    ])('%s also revalidates the shared homepage tag', async (_name, body) => {
      const response = await POST(createRequest({ ...body, token: 'secret-token' }))
      const data = await response.json()
      expect(response.status).toBe(200)
      expect(mockRevalidateTag).toHaveBeenCalledTimes(1)
      expect(mockRevalidateTag).toHaveBeenCalledWith('homepage')
      expect(data.homepageRevalidated).toBe(true)
    })

    it('reports a failed tag revalidation without failing the clear', async () => {
      jest.spyOn(console, 'error').mockImplementation(() => {})
      mockRevalidateTag.mockImplementation(() => {
        throw new Error('revalidateTag unavailable')
      })
      const response = await POST(createRequest({ all: true, token: 'secret-token' }))
      const data = await response.json()
      expect(response.status).toBe(200)
      expect(data.homepageRevalidated).toBe(false)
    })
  })

  describe('without CACHE_CLEAR_TOKEN configured, every branch is refused', () => {
    it.each([
      ['all', { all: true }],
      ['all with a token', { all: true, token: 'any-token' }],
      ['pattern', { pattern: 'news' }],
      ['an empty body', {}],
    ])('%s -> 403', async (_name, body) => {
      const response = await POST(createRequest(body))
      const data = await response.json()
      expect(response.status).toBe(403)
      expect(data.success).toBe(false)
      expect(data.error).toBe(NOT_CONFIGURED)
      expectNothingCleared()
    })

    it.each([['an empty string', ''], ['whitespace', '   ']])(
      'treats %s as not configured',
      async (_name, value) => {
        process.env.CACHE_CLEAR_TOKEN = value
        const response = await POST(createRequest({ all: true, token: 'some-token' }))
        expect(response.status).toBe(403)
        expect((await response.json()).error).toBe(NOT_CONFIGURED)
        expectNothingCleared()
      }
    )

    it('refuses all even when no Redis variables are set (no longer a bypass)', async () => {
      const response = await POST(createRequest({ all: true }))
      expect(response.status).toBe(403)
      expectNothingCleared()
    })
  })

  describe('with CACHE_CLEAR_TOKEN configured', () => {
    beforeEach(() => {
      process.env.CACHE_CLEAR_TOKEN = 'secret-token'
    })

    it.each([
      ['missing', {}],
      ['empty', { token: '' }],
      ['whitespace', { token: '   ' }],
      ['null', { token: null }],
      ['a number', { token: 123 }],
    ])('a %s token is 403 on every branch', async (_name, tokenPart) => {
      for (const body of [{ all: true }, { pattern: 'news' }, {}]) {
        const response = await POST(createRequest({ ...body, ...tokenPart }))
        expect(response.status).toBe(403)
        expect((await response.json()).error).toBe(TOKEN_REQUIRED)
      }
      expectNothingCleared()
    })

    it.each([
      ['all', { all: true }],
      ['pattern', { pattern: 'news' }],
      ['an empty body', {}],
    ])('a wrong token is 403 for %s', async (_name, body) => {
      const response = await POST(createRequest({ ...body, token: 'wrong-token' }))
      expect(response.status).toBe(403)
      expect((await response.json()).error).toBe('Invalid token provided.')
      expectNothingCleared()
    })

    it('a token that only shares a prefix is rejected', async () => {
      const response = await POST(createRequest({ all: true, token: 'secret-token-extra' }))
      expect(response.status).toBe(403)
      expectNothingCleared()
    })

    it('malformed JSON carries no token and is refused', async () => {
      const request = new NextRequest('http://localhost:3000/api/clear-cache', {
        method: 'POST',
        body: 'invalid-json',
        headers: { 'Content-Type': 'application/json' },
      })
      const response = await POST(request)
      expect(response.status).toBe(403)
      expectNothingCleared()
    })
  })

  describe('GET - Development Only', () => {
    it('should return help in development environment', async () => {
      process.env.NODE_ENV = 'development'

      const response = await GET()
      const data = await response.json()

      expect(response.status).toBe(200)
      expect(data.message).toBe('Use POST to clear cache.')
      expect(data.options).toBeDefined()
      expect(data.note).toContain('Every operation requires CACHE_CLEAR_TOKEN')
    })

    it('should reject GET in production environment', async () => {
      process.env.NODE_ENV = 'production'

      const response = await GET()
      const data = await response.json()

      expect(response.status).toBe(403)
      expect(data.error).toBe('Not available in production')
    })
  })
})
