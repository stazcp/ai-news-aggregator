import { StoryCluster } from '@/types'

export type SummaryPurpose = 'article' | 'cluster' | 'category'

const NON_CACHEABLE_SUMMARY_VALUES = new Set([
  'summary not available',
  'summary could not be generated.',
  'an error occurred while generating the cluster summary.',
])

/**
 * Create a consistent cache key for AI summaries regardless of the caller.
 */
export function getSummaryCacheKey(purpose: SummaryPurpose, id: string): string {
  const sanitizedId = (id || '').trim() || 'unknown'
  // Versions bumped when the key contents changed meaning: cluster v3 and
  // category v2 hold only text generated from server-resolved content.
  const versionTag = purpose === 'cluster' ? 'v3' : purpose === 'category' ? 'v2' : 'v1'
  return `Summary-${versionTag}-${purpose}-${sanitizedId}`
}

/** Request contract for POST /api/summarize, shared by the route and the client hook. */
export const CLUSTER_ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/
export const CATEGORY_ID_PATTERN = /^category-[a-z0-9]{1,13}$/
export const MAX_CLUSTER_MEMBER_COUNT = 500

/** Cache id for a live cluster summary: cluster id plus member count, so a grown story regenerates. */
export function getClusterMemberCacheId(clusterId: string, memberCount: number): string {
  return `${clusterId}:${memberCount}`
}

/**
 * Create a deterministic ID for cluster summaries so cache hits line up
 * between server warmup and client requests. Prefers the stored cluster id.
 */
export function getClusterSummaryId(cluster: StoryCluster): string {
  const stableId = typeof cluster.id === 'string' ? cluster.id.trim() : ''
  if (stableId) return stableId
  const ids = cluster.articleIds && cluster.articleIds.length > 0
    ? [...cluster.articleIds]
    : (cluster.articles || []).map((a) => a.id)
  const key = ids.filter(Boolean).sort().join('-')
  return key ? `cluster-${key}` : `cluster-${(cluster.clusterTitle || 'unknown').trim()}`
}

export function shouldPersistSummaryToCache(summary: string | null | undefined): summary is string {
  if (typeof summary !== 'string') return false
  const normalized = summary.trim().toLowerCase()
  if (!normalized) return false
  return !NON_CACHEABLE_SUMMARY_VALUES.has(normalized)
}
