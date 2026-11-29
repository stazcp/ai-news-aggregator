// Ingestion of selected YouTube channels' upload feeds as Articles.
// YouTube publishes per-channel RSS at https://www.youtube.com/feeds/videos.xml?channel_id=...
// (Atom with yt:videoId and media:group/media:description entries).
import Parser from 'rss-parser'
import type { Article, YouTubeChannel } from '@/types'
import { channelFeedUrl, isValidVideoId } from './constants'
import { getSelectedChannels } from './channelStore'
import { ENV_DEFAULTS, envInt } from '@/lib/config/env'
import { sliceWholeCodePoints } from '@/lib/utils/codePoints'

// Reuse an existing category so severity/topic filtering need no changes
// ('AI' is in rss-feeds.json categoryMeta and aliased to the 'Artificial Intelligence' topic).
export const YOUTUBE_VIDEO_CATEGORY = 'AI'

// Card blurb length; the full text (capped) goes to `content` for the archive
const DESCRIPTION_MAX_LENGTH = 300
export const VIDEO_CONTENT_MAX_LENGTH = 4000

// Uploads older than this are not ingested (the feed lists the latest ~15
// uploads, which for a quiet channel can reach back months)
export const VIDEO_MAX_AGE_DAYS = 14
const VIDEO_MAX_AGE_MS = VIDEO_MAX_AGE_DAYS * 24 * 60 * 60 * 1000

const parser = new Parser({
  timeout: 10000,
  headers: {
    'User-Agent': 'Mozilla/5.0 (compatible; RSS Reader)',
  },
  customFields: {
    item: [
      ['yt:videoId', 'yt:videoId'],
      ['media:group', 'media:group'],
    ],
  },
})

// media:group children come back from xml2js in a few shapes depending on
// parser options; handle string, { _: string } and single-element array forms.
function extractMediaDescription(mediaGroup: unknown): string {
  if (!mediaGroup || typeof mediaGroup !== 'object') return ''
  const raw = (mediaGroup as Record<string, unknown>)['media:description']
  const candidate = Array.isArray(raw) ? raw[0] : raw
  if (typeof candidate === 'string') return candidate.trim()
  if (candidate && typeof candidate === 'object') {
    const text = (candidate as Record<string, unknown>)['_']
    if (typeof text === 'string') return text.trim()
  }
  return ''
}

function truncateDescription(text: string): string {
  if (text.length <= DESCRIPTION_MAX_LENGTH) return text
  const cut = text.slice(0, DESCRIPTION_MAX_LENGTH)
  const lastSpace = cut.lastIndexOf(' ')
  return `${cut.slice(0, lastSpace > 0 ? lastSpace : DESCRIPTION_MAX_LENGTH).trimEnd()}…`
}

function extractVideoId(item: Record<string, any>): string | null {
  const direct = typeof item['yt:videoId'] === 'string' ? item['yt:videoId'].trim() : ''
  if (direct !== '') return isValidVideoId(direct) ? direct : null
  // Fallback: derive from the watch URL
  try {
    const link = typeof item.link === 'string' ? item.link : ''
    const v = new URL(link).searchParams.get('v')
    if (isValidVideoId(v)) return v
  } catch {}
  return null
}

interface ChannelFetch {
  /** Videos parsed from the feed (valid id), before the age cut */
  parsed: number
  /** Videos within VIDEO_MAX_AGE_DAYS */
  videos: Article[]
}

async function fetchChannelFeed(channel: YouTubeChannel, now: number): Promise<ChannelFetch> {
  if (!channel?.id) return { parsed: 0, videos: [] }

  try {
    const feed = await parser.parseURL(channelFeedUrl(channel.id))
    if (!feed.items || feed.items.length === 0) return { parsed: 0, videos: [] }

    const PER_FEED_LIMIT = envInt('FEED_ITEMS_PER_FEED', ENV_DEFAULTS.feedItemsPerFeed)

    const parsed = feed.items
      .slice(0, PER_FEED_LIMIT)
      .map((item): Article | null => {
        try {
          const videoId = extractVideoId(item as Record<string, any>)
          if (!videoId) return null
          // No date = age unknown: skip rather than stamp it as new
          const publishedAt = item.pubDate || item.isoDate
          if (!publishedAt) return null

          const fullText = extractMediaDescription((item as Record<string, any>)['media:group'])

          return {
            id: `video-${videoId}`,
            title: item.title?.trim() || 'Untitled Video',
            description: truncateDescription(fullText),
            content: sliceWholeCodePoints(fullText, 0, VIDEO_CONTENT_MAX_LENGTH),
            url: item.link?.trim() || `https://www.youtube.com/watch?v=${videoId}`,
            urlToImage: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
            publishedAt,
            source: {
              name: channel.title,
              url: `https://www.youtube.com/channel/${encodeURIComponent(channel.id)}`,
            },
            category: YOUTUBE_VIDEO_CATEGORY,
            sourceType: 'video',
            videoId,
          }
        } catch (error) {
          console.warn(`Warning: Error processing video item from ${channel.title}:`, error)
          return null
        }
      })
      .filter((article): article is Article => article !== null)

    // Unparseable dates are dropped too: their age cannot be checked either
    const videos = parsed.filter((article) => {
      const published = Date.parse(article.publishedAt)
      return !Number.isNaN(published) && now - published <= VIDEO_MAX_AGE_MS
    })
    return { parsed: parsed.length, videos }
  } catch (error) {
    console.warn(`⚠️ Failed to fetch YouTube feed for channel ${channel.title} (${channel.id}):`, error)
    return { parsed: 0, videos: [] }
  }
}

/**
 * Fetch one channel's upload feed and map entries from the last
 * VIDEO_MAX_AGE_DAYS to Articles. Never throws; errors are logged and yield [].
 */
export async function fetchChannelVideos(
  channel: YouTubeChannel,
  now: number = Date.now()
): Promise<Article[]> {
  return (await fetchChannelFeed(channel, now)).videos
}

export interface ChannelVideoStats {
  /** Channels in the saved selection; null when the selection could not be read */
  channelsRead: number | null
  /** Videos parsed from the channels' feeds */
  videosFetched: number
  /** Of those, videos recent enough to ingest */
  videosRecent: number
}

export interface ChannelVideosResult {
  videos: Article[]
  stats: ChannelVideoStats
}

/**
 * Fetch videos for all selected channels concurrently.
 * Zero selected channels costs a single store read and returns no videos.
 * Never throws: a selection read failure is reported as channelsRead: null.
 */
export async function fetchAllChannelVideos(now: number = Date.now()): Promise<ChannelVideosResult> {
  let channels: YouTubeChannel[]
  try {
    channels = await getSelectedChannels()
  } catch (error) {
    console.warn('⚠️ Failed to read the selected YouTube channels:', error)
    return { videos: [], stats: { channelsRead: null, videosFetched: 0, videosRecent: 0 } }
  }

  // Fetch in batches of 8 to match the RSS pipeline's concurrency cap
  const BATCH_SIZE = 8
  const results: ChannelFetch[] = []
  for (let i = 0; i < channels.length; i += BATCH_SIZE) {
    const batch = channels.slice(i, i + BATCH_SIZE)
    results.push(...(await Promise.all(batch.map((channel) => fetchChannelFeed(channel, now)))))
  }
  const videos = results.flatMap((r) => r.videos)
  return {
    videos,
    stats: {
      channelsRead: channels.length,
      videosFetched: results.reduce((sum, r) => sum + r.parsed, 0),
      videosRecent: videos.length,
    },
  }
}

/** One summary line for run logs. Distinguishes a failed selection read from zero channels. */
export function formatChannelVideoStats(stats: ChannelVideoStats | null, videosKept: number): string {
  if (!stats) return `📺 YouTube: channels=not-read (served from all-news cache), videos kept=${videosKept}`
  const channels = stats.channelsRead === null ? 'READ-FAILED' : String(stats.channelsRead)
  return (
    `📺 YouTube: channels=${channels}, videos fetched=${stats.videosFetched}, ` +
    `recent (≤${VIDEO_MAX_AGE_DAYS}d)=${stats.videosRecent}, kept=${videosKept}`
  )
}
