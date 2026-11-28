export interface Article {
  id: string
  title: string
  description?: string
  content?: string
  url: string
  urlToImage: string
  imageWidth?: number
  imageHeight?: number
  publishedAt: string
  source: {
    name: string
    url: string
  }
  category: string
  summary?: string
  // Optional media metadata: 'rss' (default) for standard articles, 'video' for YouTube items
  sourceType?: 'rss' | 'video'
  videoId?: string
}

export interface YouTubeChannel {
  id: string
  title: string
  thumbnail?: string
}

export interface StoryCluster {
  clusterTitle: string
  articleIds: string[]
  summary?: string
  // Stored one-sentence card summary (batch job); absent on older rows
  shortSummary?: string
  articles?: Article[]
  imageUrls?: string[]
  // Optional, topic-aware summary data provided by parent for client summary generation
  summarySeed?: string
  summaryKey?: string
  // Scoring and severity metadata (optional)
  score?: number
  severity?: {
    level: number
    label: string
    reasons?: string[]
  }
  // Stable ID (hash of sorted articleIds) and related cluster links
  id?: string
  relatedClusterIds?: string[]
}

export interface NewsResponse {
  articles: Article[]
  totalResults: number
  page: number
}
