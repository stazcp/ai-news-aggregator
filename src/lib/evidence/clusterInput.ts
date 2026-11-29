// Rows of the articles table as scripts/persist-clusters.ts loads them, and
// their mapping back into clustering-engine input.
import type { Article } from '@/types'
import { readStoredMediaFields } from '@/lib/youtube/constants'

export interface ClusterArticleRow {
  id: string
  title: string
  body: string
  url: string
  category: string | null
  published_at: string
  source: string
  raw_json: {
    urlToImage?: string
    imageWidth?: number
    imageHeight?: number
    source?: { name?: string; url?: string }
    sourceType?: unknown
    videoId?: unknown
  } | null
}

// Rebuild clustering-engine input from the slim DB representation. The DB id
// (ev-…) doubles as the in-memory Article.id, so cluster membership maps back
// to rows trivially; the stored body stands in for the feed description.
export function toClusterArticle(row: ClusterArticleRow): Article {
  return {
    id: row.id,
    title: row.title,
    description: row.body,
    url: row.url,
    urlToImage: row.raw_json?.urlToImage || '',
    imageWidth: row.raw_json?.imageWidth,
    imageHeight: row.raw_json?.imageHeight,
    publishedAt: new Date(row.published_at).toISOString(),
    source: {
      name: row.raw_json?.source?.name || row.source,
      url: row.raw_json?.source?.url || '',
    },
    category: row.category || 'Other',
    // Lets story category selection tell videos apart (validated stored data)
    ...readStoredMediaFields(row.raw_json),
  }
}
