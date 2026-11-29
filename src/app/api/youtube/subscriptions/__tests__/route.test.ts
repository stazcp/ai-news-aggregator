import { NextRequest } from 'next/server'
import { GET } from '../route'

jest.mock('../../../../../lib/youtube/google', () => {
  const actual = jest.requireActual('../../../../../lib/youtube/google')
  return {
    ...actual,
    fetchAllSubscriptions: jest.fn(),
    verifyAccessToken: jest.fn(),
  }
})

import {
  fetchAllSubscriptions,
  GoogleApiError,
  verifyAccessToken,
} from '../../../../../lib/youtube/google'
const mockVerifyAccessToken = verifyAccessToken as jest.MockedFunction<typeof verifyAccessToken>
const mockFetchAllSubscriptions = fetchAllSubscriptions as jest.MockedFunction<
  typeof fetchAllSubscriptions
>

function createRequest(tokenCookie?: string) {
  const headers: Record<string, string> = {}
  if (tokenCookie !== undefined) headers.cookie = `yt_access_token=${tokenCookie}`
  return new NextRequest('http://localhost:3000/api/youtube/subscriptions', { headers })
}

describe('/api/youtube/subscriptions', () => {
  const originalEnv = process.env

  beforeEach(() => {
    jest.clearAllMocks()
    process.env = {
      ...originalEnv,
      GOOGLE_CLIENT_ID: 'test-client-id',
      GOOGLE_CLIENT_SECRET: 'test-client-secret',
      GOOGLE_REDIRECT_URI: 'http://localhost:3000/api/youtube/callback',
      YOUTUBE_OWNER_EMAILS: 'owner@example.com',
    }
    mockVerifyAccessToken.mockResolvedValue({ email: 'owner@example.com', emailVerified: true })
  })

  describe('owner check', () => {
    it('refuses a signed-in non-owner with 403 and their own address, without calling YouTube', async () => {
      mockVerifyAccessToken.mockResolvedValue({ email: 'Other@Example.com', emailVerified: true })

      const response = await GET(createRequest('some-token'))
      const data = await response.json()

      expect(response.status).toBe(403)
      expect(data.reason).toBe('not_owner')
      expect(data.signedInAs).toBe('Other@Example.com')
      expect(mockFetchAllSubscriptions).not.toHaveBeenCalled()
    })

    it('refuses an unverified email without echoing it', async () => {
      mockVerifyAccessToken.mockResolvedValue({ email: 'owner@example.com', emailVerified: false })

      const response = await GET(createRequest('some-token'))
      const data = await response.json()

      expect(response.status).toBe(403)
      expect(data.reason).toBe('email_unverified')
      expect(data).not.toHaveProperty('signedInAs')
      expect(mockFetchAllSubscriptions).not.toHaveBeenCalled()
    })

    it('returns 401 for an invalid session before revealing owner configuration', async () => {
      delete process.env.YOUTUBE_OWNER_EMAILS
      mockVerifyAccessToken.mockResolvedValue(null)

      const response = await GET(createRequest('some-token'))
      const data = await response.json()

      expect(response.status).toBe(401)
      expect(data).not.toHaveProperty('missing')
      expect(mockFetchAllSubscriptions).not.toHaveBeenCalled()
    })

    it('returns 403 naming YOUTUBE_OWNER_EMAILS when unset, for a valid session', async () => {
      delete process.env.YOUTUBE_OWNER_EMAILS

      const response = await GET(createRequest('some-token'))
      const data = await response.json()

      expect(response.status).toBe(403)
      expect(data.missing).toEqual(['YOUTUBE_OWNER_EMAILS'])
      expect(mockFetchAllSubscriptions).not.toHaveBeenCalled()
    })
  })

  afterAll(() => {
    process.env = originalEnv
  })

  it('returns a generic 503 and logs the missing env vars when OAuth is unconfigured', async () => {
    delete process.env.GOOGLE_CLIENT_ID
    delete process.env.GOOGLE_CLIENT_SECRET
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {})

    const response = await GET(createRequest('some-token'))
    const data = await response.json()

    expect(response.status).toBe(503)
    expect(data).toEqual({ error: 'YouTube is not available yet' })
    expect(JSON.stringify(data)).not.toContain('GOOGLE_')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET'))
    warn.mockRestore()
    expect(mockFetchAllSubscriptions).not.toHaveBeenCalled()
  })

  it('returns 401 when the token cookie is absent', async () => {
    const response = await GET(createRequest())
    const data = await response.json()

    expect(response.status).toBe(401)
    expect(data.error).toContain('Not connected to YouTube')
    expect(mockFetchAllSubscriptions).not.toHaveBeenCalled()
  })

  it('returns the subscription list without exposing the token', async () => {
    mockFetchAllSubscriptions.mockResolvedValue([
      { id: 'UC1', title: 'Channel One', thumbnail: 'https://t/1.jpg' },
      { id: 'UC2', title: 'Channel Two' },
    ])

    const response = await GET(createRequest('secret-access-token'))
    const data = await response.json()

    expect(response.status).toBe(200)
    expect(data).toEqual({
      channels: [
        { id: 'UC1', title: 'Channel One', thumbnail: 'https://t/1.jpg' },
        { id: 'UC2', title: 'Channel Two' },
      ],
    })
    expect(mockFetchAllSubscriptions).toHaveBeenCalledWith('secret-access-token')
    expect(JSON.stringify(data)).not.toContain('secret-access-token')
    expect(response.headers.get('cache-control')).toBe('no-store')
  })

  it('returns 401 and clears the cookie when Google rejects the token', async () => {
    mockFetchAllSubscriptions.mockRejectedValue(
      new GoogleApiError(401, 'YouTube subscriptions request failed (HTTP 401)')
    )

    const response = await GET(createRequest('expired-token'))
    const data = await response.json()

    expect(response.status).toBe(401)
    expect(data.error).toContain('expired')
    const cookie = response.cookies.get('yt_access_token')
    expect(cookie!.value).toBe('')
    expect(cookie!.maxAge).toBe(0)
    expect(response.headers.get('cache-control')).toBe('no-store')
  })

  it('returns 429 with no-store on a quota error', async () => {
    mockFetchAllSubscriptions.mockRejectedValue(
      new GoogleApiError(403, 'YouTube subscriptions request failed (HTTP 403)', 'quotaExceeded')
    )

    const response = await GET(createRequest('some-token'))

    expect(response.status).toBe(429)
    expect(response.headers.get('cache-control')).toBe('no-store')
  })

  it('returns 502 on other Google failures', async () => {
    mockFetchAllSubscriptions.mockRejectedValue(
      new GoogleApiError(500, 'YouTube subscriptions request failed (HTTP 500)')
    )
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {})

    const response = await GET(createRequest('some-token'))
    const data = await response.json()

    expect(response.status).toBe(502)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(data.error).toBe('Failed to fetch YouTube subscriptions')
    expect(JSON.stringify(consoleSpy.mock.calls)).not.toContain('some-token')

    consoleSpy.mockRestore()
  })
})
