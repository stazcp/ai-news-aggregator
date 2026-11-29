import { NextRequest } from 'next/server'
import { GET, PUT } from '../route'

jest.mock('../../../../../lib/youtube/channelStore', () => ({
  getSelectedChannels: jest.fn(),
  setSelectedChannels: jest.fn(),
}))

jest.mock('../../../../../lib/cache', () => ({
  setCachedData: jest.fn(),
}))

jest.mock('../../../../../lib/youtube/google', () => {
  const actual = jest.requireActual('../../../../../lib/youtube/google')
  return {
    GoogleApiError: actual.GoogleApiError,
    verifyAccessToken: jest.fn(),
  }
})

import { getSelectedChannels, setSelectedChannels } from '../../../../../lib/youtube/channelStore'
import { GoogleApiError, verifyAccessToken } from '../../../../../lib/youtube/google'
import { setCachedData } from '../../../../../lib/cache'
const mockSetCachedData = setCachedData as jest.MockedFunction<typeof setCachedData>
const mockGetSelectedChannels = getSelectedChannels as jest.MockedFunction<
  typeof getSelectedChannels
>
const mockSetSelectedChannels = setSelectedChannels as jest.MockedFunction<
  typeof setSelectedChannels
>
const mockVerifyAccessToken = verifyAccessToken as jest.MockedFunction<typeof verifyAccessToken>

// Valid YouTube channel ids: "UC" + 22 URL-safe base64 chars
const UC1 = 'UCaaaaaaaaaaaaaaaaaaaaaa'
const UC2 = 'UCbbbbbbbbbbbbbbbbbbbbbb'
const THUMB = 'https://yt3.ggpht.com/avatar=s88'

function createPutRequest(body: unknown, { withToken = true } = {}) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (withToken) headers.Cookie = 'yt_access_token=test-token'
  return new NextRequest('http://localhost:3000/api/youtube/channels', {
    method: 'PUT',
    body: JSON.stringify(body),
    headers,
  })
}

const OWNER = { email: 'owner@example.com', emailVerified: true }

describe('/api/youtube/channels', () => {
  const originalOwners = process.env.YOUTUBE_OWNER_EMAILS

  afterAll(() => {
    if (originalOwners === undefined) delete process.env.YOUTUBE_OWNER_EMAILS
    else process.env.YOUTUBE_OWNER_EMAILS = originalOwners
  })

  beforeEach(() => {
    jest.clearAllMocks()
    process.env.YOUTUBE_OWNER_EMAILS = 'owner@example.com'
    mockGetSelectedChannels.mockResolvedValue([])
    mockSetSelectedChannels.mockResolvedValue(undefined)
    mockSetCachedData.mockResolvedValue(undefined)
    mockVerifyAccessToken.mockResolvedValue(OWNER)
  })

  describe('GET', () => {
    it('returns the stored selection', async () => {
      mockGetSelectedChannels.mockResolvedValue([{ id: UC1, title: 'Channel One' }])

      const response = await GET()
      const data = await response.json()

      expect(response.status).toBe(200)
      expect(data).toEqual({ channels: [{ id: UC1, title: 'Channel One' }] })
    })

    it('returns 500 when the store throws', async () => {
      mockGetSelectedChannels.mockRejectedValue(new Error('redis down'))
      const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {})

      const response = await GET()
      const data = await response.json()

      expect(response.status).toBe(500)
      expect(data.error).toBe('Failed to read selected channels')

      consoleSpy.mockRestore()
    })
  })

  describe('PUT', () => {
    it('saves a valid selection and returns it', async () => {
      const channels = [
        { id: UC1, title: 'Channel One', thumbnail: THUMB },
        { id: UC2, title: 'Channel Two' },
      ]

      const response = await PUT(createPutRequest({ channels }))
      const data = await response.json()

      expect(response.status).toBe(200)
      expect(data).toEqual({ channels })
      expect(mockVerifyAccessToken).toHaveBeenCalledWith('test-token')
      expect(mockSetSelectedChannels).toHaveBeenCalledWith(channels)
      expect(mockSetCachedData).toHaveBeenCalledWith('all-news', [], 1)
    })

    it('rejects writes without the YouTube access token cookie', async () => {
      const response = await PUT(
        createPutRequest({ channels: [{ id: UC1, title: 'One' }] }, { withToken: false })
      )
      const data = await response.json()

      expect(response.status).toBe(401)
      expect(data.error).toContain('Not connected to YouTube')
      expect(mockVerifyAccessToken).not.toHaveBeenCalled()
      expect(mockSetSelectedChannels).not.toHaveBeenCalled()
    })

    it('rejects writes when the token fails Google verification', async () => {
      mockVerifyAccessToken.mockResolvedValue(null)

      const response = await PUT(createPutRequest({ channels: [{ id: UC1, title: 'One' }] }))
      const data = await response.json()

      expect(response.status).toBe(401)
      expect(data.error).toContain('Sign in again')
      expect(mockSetSelectedChannels).not.toHaveBeenCalled()
    })

    it('fails closed (502) when Google verification is unreachable', async () => {
      mockVerifyAccessToken.mockRejectedValue(new GoogleApiError(502, 'tokeninfo down'))
      const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {})

      const response = await PUT(createPutRequest({ channels: [{ id: UC1, title: 'One' }] }))

      expect(response.status).toBe(502)
      expect(mockSetSelectedChannels).not.toHaveBeenCalled()

      consoleSpy.mockRestore()
    })

    describe('owner check', () => {
      const put = () => PUT(createPutRequest({ channels: [{ id: UC1, title: 'One' }] }))

      it('allows the owner regardless of case and surrounding whitespace', async () => {
        process.env.YOUTUBE_OWNER_EMAILS = ' other@example.com ,  Owner@Example.COM '
        mockVerifyAccessToken.mockResolvedValue({ email: 'OWNER@example.com', emailVerified: true })

        const response = await put()

        expect(response.status).toBe(200)
        expect(mockSetSelectedChannels).toHaveBeenCalled()
      })

      it('refuses a verified account that is not the owner', async () => {
        mockVerifyAccessToken.mockResolvedValue({ email: 'someone@example.com', emailVerified: true })

        const response = await put()
        const data = await response.json()

        expect(response.status).toBe(403)
        expect(data.error).toBe('Only the configured owner can change the channel list.')
        expect(data.reason).toBe('not_owner')
        // The caller's own verified address, so the owner can see which one to configure
        expect(data.signedInAs).toBe('someone@example.com')
        expect(mockSetSelectedChannels).not.toHaveBeenCalled()
        expect(mockSetCachedData).not.toHaveBeenCalled()
      })

      it('refuses the owner email when Google does not report it verified', async () => {
        mockVerifyAccessToken.mockResolvedValue({ email: 'owner@example.com', emailVerified: false })

        const response = await put()
        const data = await response.json()

        expect(response.status).toBe(403)
        expect(data).not.toHaveProperty('signedInAs')
        expect(mockSetSelectedChannels).not.toHaveBeenCalled()
      })

      it('refuses a token without an email (granted before the email scope)', async () => {
        mockVerifyAccessToken.mockResolvedValue({ email: null, emailVerified: false })

        const response = await put()
        const data = await response.json()

        expect(response.status).toBe(403)
        expect(data.error).toContain('Sign in again')
        expect(mockSetSelectedChannels).not.toHaveBeenCalled()
      })

      it.each([
        ['unset', undefined],
        ['empty', ''],
        ['only separators', ' , ,'],
      ])('refuses every write when YOUTUBE_OWNER_EMAILS is %s', async (_label, value) => {
        if (value === undefined) delete process.env.YOUTUBE_OWNER_EMAILS
        else process.env.YOUTUBE_OWNER_EMAILS = value

        const response = await put()
        const data = await response.json()

        expect(response.status).toBe(403)
        expect(data.error).toContain('YOUTUBE_OWNER_EMAILS')
        expect(data.missing).toEqual(['YOUTUBE_OWNER_EMAILS'])
        expect(mockSetSelectedChannels).not.toHaveBeenCalled()
      })

      it('says the list has no valid addresses when it is set but unusable', async () => {
        process.env.YOUTUBE_OWNER_EMAILS = 'not-an-email, jos\u00e9@example.com'

        const response = await put()
        const data = await response.json()

        expect(response.status).toBe(403)
        expect(data.reason).toBe('owner_list_invalid')
        expect(data.error).toContain('has no valid addresses')
        expect(data.error).not.toContain('set the')
        expect(mockSetSelectedChannels).not.toHaveBeenCalled()
      })

      it('accepts a quoted owner entry', async () => {
        process.env.YOUTUBE_OWNER_EMAILS = '"owner@example.com"'
        const response = await put()
        expect(response.status).toBe(200)
      })

      it.each([
        ['no cookie (401)', { withToken: false }, () => {}],
        ['invalid session (401)', {}, () => mockVerifyAccessToken.mockResolvedValue(null)],
        [
          'Google unreachable (502)',
          {},
          () => mockVerifyAccessToken.mockRejectedValue(new GoogleApiError(502, 'down')),
        ],
        [
          'not the owner (403)',
          {},
          () => mockVerifyAccessToken.mockResolvedValue({ email: 'x@example.com', emailVerified: true }),
        ],
      ])('marks the refusal no-store: %s', async (_label, opts, setup) => {
        setup()
        const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
        const response = await PUT(createPutRequest({ channels: [{ id: UC1, title: 'One' }] }, opts))
        expect(response.status).toBeGreaterThanOrEqual(400)
        expect(response.headers.get('cache-control')).toBe('no-store')
        consoleSpy.mockRestore()
      })

      it('gives an unauthenticated caller the plain 401 even when no owner is configured', async () => {
        delete process.env.YOUTUBE_OWNER_EMAILS

        const response = await PUT(
          createPutRequest({ channels: [{ id: UC1, title: 'One' }] }, { withToken: false })
        )
        const data = await response.json()

        expect(response.status).toBe(401)
        expect(data).not.toHaveProperty('missing')
        expect(mockSetSelectedChannels).not.toHaveBeenCalled()
      })

      it('refuses a non-ASCII presented address instead of case-folding it', async () => {
        // U+212A KELVIN SIGN lowercases to "k"
        process.env.YOUTUBE_OWNER_EMAILS = 'kim@example.com'
        mockVerifyAccessToken.mockResolvedValue({ email: '\u212Aim@example.com', emailVerified: true })

        const response = await put()

        expect(response.status).toBe(403)
        expect(mockSetSelectedChannels).not.toHaveBeenCalled()
      })
    })

    it('still saves when the all-news invalidation fails', async () => {
      mockSetCachedData.mockRejectedValue(new Error('redis down'))
      const consoleSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})

      const response = await PUT(createPutRequest({ channels: [{ id: UC1, title: 'One' }] }))
      const data = await response.json()

      expect(response.status).toBe(200)
      expect(data.channels).toEqual([{ id: UC1, title: 'One' }])

      consoleSpy.mockRestore()
    })

    it('cuts a long title without splitting a surrogate pair', async () => {
      const title = `${'a'.repeat(199)}\u{1F680}tail`
      const response = await PUT(createPutRequest({ channels: [{ id: UC1, title }] }))
      const data = await response.json()

      expect(response.status).toBe(200)
      expect(data.channels).toEqual([{ id: UC1, title: 'a'.repeat(199) }])
    })

    it('strips unknown fields from channel entries', async () => {
      const response = await PUT(
        createPutRequest({
          channels: [{ id: UC1, title: 'One', extra: 'nope', thumbnail: THUMB }],
        })
      )
      const data = await response.json()

      expect(response.status).toBe(200)
      expect(data.channels).toEqual([{ id: UC1, title: 'One', thumbnail: THUMB }])
    })

    it('drops thumbnails that are not https Google avatar URLs', async () => {
      const response = await PUT(
        createPutRequest({
          channels: [{ id: UC1, title: 'One', thumbnail: 'https://evil.example.com/pixel.gif' }],
        })
      )
      const data = await response.json()

      expect(response.status).toBe(200)
      expect(data.channels).toEqual([{ id: UC1, title: 'One' }])
    })

    it('truncates oversized titles', async () => {
      const response = await PUT(
        createPutRequest({ channels: [{ id: UC1, title: 'x'.repeat(5000) }] })
      )
      const data = await response.json()

      expect(response.status).toBe(200)
      expect(data.channels[0].title).toHaveLength(200)
    })

    it('rejects ids that are not YouTube channel ids', async () => {
      const response = await PUT(
        createPutRequest({ channels: [{ id: 'not-a-channel', title: 'Bad' }] })
      )
      const data = await response.json()

      expect(response.status).toBe(400)
      expect(data.error).toContain('Invalid channel entry')
      expect(mockSetSelectedChannels).not.toHaveBeenCalled()
    })

    it('rejects a body without a channels array', async () => {
      const response = await PUT(createPutRequest({ channels: 'nope' }))
      const data = await response.json()

      expect(response.status).toBe(400)
      expect(data.error).toContain('Invalid body')
      expect(mockSetSelectedChannels).not.toHaveBeenCalled()
    })

    it('rejects malformed JSON', async () => {
      const request = new NextRequest('http://localhost:3000/api/youtube/channels', {
        method: 'PUT',
        body: 'not-json',
        headers: { 'Content-Type': 'application/json', Cookie: 'yt_access_token=test-token' },
      })

      const response = await PUT(request)

      expect(response.status).toBe(400)
      expect(mockSetSelectedChannels).not.toHaveBeenCalled()
    })

    it('rejects entries with missing or non-string id/title', async () => {
      const response = await PUT(
        createPutRequest({ channels: [{ id: UC1, title: 'ok' }, { id: 123, title: 'bad' }] })
      )
      const data = await response.json()

      expect(response.status).toBe(400)
      expect(data.error).toContain('Invalid channel entry')
      expect(mockSetSelectedChannels).not.toHaveBeenCalled()
    })

    it('rejects more than 200 channels', async () => {
      const channels = Array.from({ length: 201 }, (_, i) => ({
        id: `UC${String(i).padStart(22, '0')}`,
        title: `C${i}`,
      }))

      const response = await PUT(createPutRequest({ channels }))
      const data = await response.json()

      expect(response.status).toBe(400)
      expect(data.error).toContain('maximum is 200')
      expect(mockSetSelectedChannels).not.toHaveBeenCalled()
    })

    it('accepts an empty selection (clears the list)', async () => {
      const response = await PUT(createPutRequest({ channels: [] }))
      const data = await response.json()

      expect(response.status).toBe(200)
      expect(data).toEqual({ channels: [] })
      expect(mockSetSelectedChannels).toHaveBeenCalledWith([])
    })
  })
})
