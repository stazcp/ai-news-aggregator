// Mock rss-parser so no network fetches happen
const mockParseURL = jest.fn()
jest.mock('rss-parser', () =>
  jest.fn().mockImplementation(() => ({
    parseURL: (...args: unknown[]) => mockParseURL(...args),
  }))
)

// Mock the channel selection store
jest.mock('../channelStore', () => ({
  getSelectedChannels: jest.fn(),
}))

import { getSelectedChannels } from '../channelStore'
import {
  fetchChannelVideos,
  fetchAllChannelVideos,
  formatChannelVideoStats,
  VIDEO_CONTENT_MAX_LENGTH,
  YOUTUBE_VIDEO_CATEGORY,
} from '../videoFeed'
import { channelFeedUrl } from '../constants'
import type { YouTubeChannel } from '@/types'

const mockGetSelectedChannels = getSelectedChannels as jest.MockedFunction<
  typeof getSelectedChannels
>

const channel: YouTubeChannel = { id: 'UCabc123', title: 'Test Channel' }

// Fixture items are published 2026-09-01T12:00Z; "now" is half a day later
const NOW = Date.parse('2026-09-02T00:00:00.000Z')
const DAY_MS = 24 * 60 * 60 * 1000

function feedItem(overrides: Record<string, unknown> = {}) {
  return {
    title: 'My Great Video',
    link: 'https://www.youtube.com/watch?v=vid00000001',
    pubDate: '2026-09-01T12:00:00.000Z',
    isoDate: '2026-09-01T12:00:00.000Z',
    'yt:videoId': 'vid00000001',
    'media:group': {
      'media:description': ['A description of the video.'],
    },
    ...overrides,
  }
}

describe('fetchChannelVideos', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('fetches the channel RSS feed URL', async () => {
    mockParseURL.mockResolvedValue({ items: [feedItem()] })
    await fetchChannelVideos(channel, NOW)
    expect(mockParseURL).toHaveBeenCalledWith(channelFeedUrl(channel.id))
  })

  it('maps feed items to video Articles', async () => {
    mockParseURL.mockResolvedValue({ items: [feedItem()] })

    const articles = await fetchChannelVideos(channel, NOW)

    expect(articles).toHaveLength(1)
    expect(articles[0]).toEqual({
      id: 'video-vid00000001',
      title: 'My Great Video',
      description: 'A description of the video.',
      content: 'A description of the video.',
      url: 'https://www.youtube.com/watch?v=vid00000001',
      urlToImage: 'https://i.ytimg.com/vi/vid00000001/hqdefault.jpg',
      publishedAt: '2026-09-01T12:00:00.000Z',
      source: {
        name: 'Test Channel',
        url: 'https://www.youtube.com/channel/UCabc123',
      },
      category: YOUTUBE_VIDEO_CATEGORY,
      sourceType: 'video',
      videoId: 'vid00000001',
    })
  })

  it('handles media:description as a plain string', async () => {
    mockParseURL.mockResolvedValue({
      items: [feedItem({ 'media:group': { 'media:description': 'Plain string description' } })],
    })
    const [article] = await fetchChannelVideos(channel, NOW)
    expect(article.description).toBe('Plain string description')
  })

  it('truncates long descriptions at a word boundary', async () => {
    const longDescription = 'word '.repeat(200).trim() // 999 chars
    mockParseURL.mockResolvedValue({
      items: [feedItem({ 'media:group': { 'media:description': [longDescription] } })],
    })

    const [article] = await fetchChannelVideos(channel, NOW)

    expect(article.description!.length).toBeLessThanOrEqual(301)
    expect(article.description!.endsWith('…')).toBe(true)
    expect(article.description).not.toContain('  ')
  })

  it('derives the videoId from the link when yt:videoId is missing', async () => {
    mockParseURL.mockResolvedValue({ items: [feedItem({ 'yt:videoId': undefined })] })
    const [article] = await fetchChannelVideos(channel, NOW)
    expect(article.videoId).toBe('vid00000001')
    expect(article.urlToImage).toBe('https://i.ytimg.com/vi/vid00000001/hqdefault.jpg')
  })

  it('skips items with no resolvable videoId', async () => {
    mockParseURL.mockResolvedValue({
      items: [feedItem({ 'yt:videoId': undefined, link: 'https://example.com/nope' }), feedItem()],
    })
    const articles = await fetchChannelVideos(channel, NOW)
    expect(articles).toHaveLength(1)
    expect(articles[0].videoId).toBe('vid00000001')
  })

  it('returns [] and warns when the feed fetch fails', async () => {
    mockParseURL.mockRejectedValue(new Error('network down'))
    await expect(fetchChannelVideos(channel, NOW)).resolves.toEqual([])
    expect(console.warn).toHaveBeenCalled()
  })

  it('returns [] for an empty feed', async () => {
    mockParseURL.mockResolvedValue({ items: [] })
    await expect(fetchChannelVideos(channel, NOW)).resolves.toEqual([])
  })
})

describe('fetchChannelVideos validation, content and age', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it.each([
    ['too short', 'abc1234567'],
    ['too long', 'abc123456789'],
    ['bad characters', 'abc<123456>'],
  ])('skips an entry whose yt:videoId is %s', async (_label, id) => {
    mockParseURL.mockResolvedValue({ items: [feedItem({ 'yt:videoId': id }), feedItem()] })
    const articles = await fetchChannelVideos(channel, NOW)
    expect(articles.map((a) => a.videoId)).toEqual(['vid00000001'])
  })

  it('skips an entry whose watch-URL fallback id is malformed', async () => {
    mockParseURL.mockResolvedValue({
      items: [
        feedItem({ 'yt:videoId': undefined, link: 'https://www.youtube.com/watch?v=x"/><img' }),
      ],
    })
    await expect(fetchChannelVideos(channel, NOW)).resolves.toEqual([])
  })

  it('keeps the full description in content (capped) and the short cut in description', async () => {
    const longText = 'word '.repeat(1000).trim() // 4999 chars
    mockParseURL.mockResolvedValue({
      items: [feedItem({ 'media:group': { 'media:description': [longText] } })],
    })
    const [article] = await fetchChannelVideos(channel, NOW)
    expect(article.content).toHaveLength(VIDEO_CONTENT_MAX_LENGTH)
    expect(longText.startsWith(article.content!)).toBe(true)
    expect(article.description!.length).toBeLessThanOrEqual(301)
  })

  it('keeps a mid-length description whole in content', async () => {
    const text = 'x'.repeat(1500)
    mockParseURL.mockResolvedValue({
      items: [feedItem({ 'media:group': { 'media:description': [text] } })],
    })
    const [article] = await fetchChannelVideos(channel, NOW)
    expect(article.content).toBe(text)
  })

  it('drops videos published more than 14 days ago and keeps the boundary', async () => {
    const iso = (ms: number) => new Date(ms).toISOString()
    mockParseURL.mockResolvedValue({
      items: [
        feedItem({ 'yt:videoId': 'aaaaaaaaaa1', pubDate: iso(NOW - 14 * DAY_MS) }),
        feedItem({ 'yt:videoId': 'aaaaaaaaaa2', pubDate: iso(NOW - 14 * DAY_MS - 1000) }),
        feedItem({ 'yt:videoId': 'aaaaaaaaaa3', pubDate: iso(NOW - DAY_MS) }),
      ],
    })
    const articles = await fetchChannelVideos(channel, NOW)
    expect(articles.map((a) => a.videoId)).toEqual(['aaaaaaaaaa1', 'aaaaaaaaaa3'])
  })

  it('drops entries with no date instead of stamping them as new', async () => {
    mockParseURL.mockResolvedValue({
      items: [feedItem({ pubDate: undefined, isoDate: undefined }), feedItem()],
    })
    const articles = await fetchChannelVideos(channel, NOW)
    expect(articles.map((a) => a.videoId)).toEqual(['vid00000001'])
    expect(articles).toHaveLength(1)
  })

  it('drops entries with an unparseable date', async () => {
    mockParseURL.mockResolvedValue({
      items: [feedItem({ pubDate: 'not a date', isoDate: undefined })],
    })
    await expect(fetchChannelVideos(channel, NOW)).resolves.toEqual([])
  })
})

describe('fetchAllChannelVideos', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('returns no videos without fetching when no channels are selected', async () => {
    mockGetSelectedChannels.mockResolvedValue([])
    await expect(fetchAllChannelVideos(NOW)).resolves.toEqual({
      videos: [],
      stats: { channelsRead: 0, videosFetched: 0, videosRecent: 0 },
    })
    expect(mockParseURL).not.toHaveBeenCalled()
  })

  it('fetches and flattens all selected channels', async () => {
    mockGetSelectedChannels.mockResolvedValue([
      { id: 'UCone', title: 'One' },
      { id: 'UCtwo', title: 'Two' },
    ])
    mockParseURL
      .mockResolvedValueOnce({ items: [feedItem({ 'yt:videoId': 'aaaaaaaaaa1', link: undefined })] })
      .mockResolvedValueOnce({ items: [feedItem({ 'yt:videoId': 'bbbbbbbbbb1', link: undefined })] })

    const { videos, stats } = await fetchAllChannelVideos(NOW)

    expect(mockParseURL).toHaveBeenCalledTimes(2)
    expect(videos.map((a) => a.videoId)).toEqual(['aaaaaaaaaa1', 'bbbbbbbbbb1'])
    expect(videos.map((a) => a.source.name)).toEqual(['One', 'Two'])
    expect(stats).toEqual({ channelsRead: 2, videosFetched: 2, videosRecent: 2 })
  })

  it('still returns other channels when one feed fails', async () => {
    mockGetSelectedChannels.mockResolvedValue([
      { id: 'UCone', title: 'One' },
      { id: 'UCtwo', title: 'Two' },
    ])
    mockParseURL
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({ items: [feedItem({ 'yt:videoId': 'bbbbbbbbbb1' })] })

    const { videos } = await fetchAllChannelVideos(NOW)
    expect(videos).toHaveLength(1)
    expect(videos[0].videoId).toBe('bbbbbbbbbb1')
  })

  it('counts fetched vs recent videos separately', async () => {
    mockGetSelectedChannels.mockResolvedValue([{ id: 'UCone', title: 'One' }])
    mockParseURL.mockResolvedValueOnce({
      items: [
        feedItem({ 'yt:videoId': 'aaaaaaaaaa1' }),
        feedItem({ 'yt:videoId': 'aaaaaaaaaa2', pubDate: '2026-01-01T00:00:00.000Z' }),
      ],
    })
    const { stats } = await fetchAllChannelVideos(NOW)
    expect(stats).toEqual({ channelsRead: 1, videosFetched: 2, videosRecent: 1 })
  })

  it('reports a selection read failure as channelsRead: null, not as zero channels', async () => {
    mockGetSelectedChannels.mockRejectedValue(new Error('db down'))
    await expect(fetchAllChannelVideos(NOW)).resolves.toEqual({
      videos: [],
      stats: { channelsRead: null, videosFetched: 0, videosRecent: 0 },
    })
  })
})

describe('formatChannelVideoStats', () => {
  it('prints the counts', () => {
    expect(
      formatChannelVideoStats({ channelsRead: 3, videosFetched: 40, videosRecent: 12 }, 10)
    ).toBe('📺 YouTube: channels=3, videos fetched=40, recent (≤14d)=12, kept=10')
  })

  it('distinguishes a failed read from zero channels', () => {
    const failed = formatChannelVideoStats(
      { channelsRead: null, videosFetched: 0, videosRecent: 0 },
      0
    )
    const zero = formatChannelVideoStats({ channelsRead: 0, videosFetched: 0, videosRecent: 0 }, 0)
    expect(failed).toContain('channels=READ-FAILED')
    expect(zero).toContain('channels=0,')
    expect(failed).not.toBe(zero)
  })

  it('says when the list came from the all-news cache', () => {
    expect(formatChannelVideoStats(null, 5)).toContain('cache')
  })
})
