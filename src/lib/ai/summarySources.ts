// Resolves what /api/summarize may summarize from the homepage snapshot the
// server already serves, so prompt text never comes from the request body.
import { getCachedData } from '@/lib/cache'
import { getCachedDbHomepage } from '@/lib/homepage/dbHomepage'
import type { HomepageData } from '@/lib/homepage/homepageGenerator'
import { buildCategorySummaryPayload, filterByTopic, isUsableClusterSummary } from '@/lib/utils'
import { sliceWholeCodePoints } from '@/lib/utils/codePoints'
import { shouldPersistSummaryToCache } from '@/lib/ai/summaryCache'
import { Article, StoryCluster } from '@/types'

const LEGACY_HOMEPAGE_KEY = 'homepage-result'

export const CLUSTER_SOURCE_ARTICLES = 8
export const SOURCE_TITLE_MAX_CHARS = 300
export const SOURCE_URL_MAX_CHARS = 500
export const SOURCE_NAME_MAX_CHARS = 100
export const CATEGORY_CONTENT_MAX_CHARS = 4000
// Label CategorySummary uses for the no-topic view
export const TRENDING_CATEGORY_LABEL = "Today's top stories"
// Must mirror CategorySummary's buildCategorySummaryPayload options exactly
const CATEGORY_PAYLOAD_OPTIONS = {
  maxClusters: 4,
  maxArticlesPerCluster: 2,
  maxStandaloneArticles: 0,
}

export class SnapshotUnavailableError extends Error {
  constructor() {
    super('Homepage snapshot unavailable')
    this.name = 'SnapshotUnavailableError'
  }
}

function hasClusters(data: unknown): data is HomepageData {
  return !!data && typeof data === 'object' && Array.isArray((data as HomepageData).storyClusters)
}

/**
 * The snapshot the homepage serves: the DB-backed one, else the legacy cache
 * entry (same order as page.tsx). Null when neither exists; throws
 * SnapshotUnavailableError when the DB read failed and no fallback exists.
 */
export async function loadServedSnapshot(): Promise<HomepageData | null> {
  let dbFailed = false
  try {
    const db = await getCachedDbHomepage()
    if (hasClusters(db)) return db
  } catch (error) {
    dbFailed = true
    console.warn('⚠️ [Summarize] DB snapshot read failed:', (error as Error)?.message ?? error)
  }
  const legacy = await getCachedData(LEGACY_HOMEPAGE_KEY)
  if (hasClusters(legacy)) return legacy
  if (dbFailed) throw new SnapshotUnavailableError()
  return null
}

function clipText(value: unknown, max: number): string {
  const text = typeof value === 'string' ? value : ''
  return text.length > max ? sliceWholeCodePoints(text, 0, max) : text
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

function isWellFormedArticle(value: unknown): value is Article {
  return isObject(value) && typeof value.id === 'string' && typeof value.title === 'string'
}

/**
 * Snapshot clusters with malformed entries removed: non-object clusters are
 * dropped, members are kept only when they have a string id and title, a
 * non-string category reads as '', and a non-string summary is treated as absent. Well-formed data passes unchanged.
 */
export function wellFormedClusters(snapshot: HomepageData): StoryCluster[] {
  const raw: unknown = snapshot?.storyClusters
  if (!Array.isArray(raw)) return []
  const out: StoryCluster[] = []
  for (const value of raw) {
    if (!isObject(value)) continue
    const cluster = value as unknown as StoryCluster
    const articles = Array.isArray(cluster.articles)
      ? cluster.articles
          .filter(isWellFormedArticle)
          .map((a) => (typeof a.category === 'string' ? a : { ...a, category: '' }))
      : []
    const clean: StoryCluster = { ...cluster, articles }
    if (typeof cluster.clusterTitle !== 'string') clean.clusterTitle = ''
    if (cluster.summary !== undefined && typeof cluster.summary !== 'string') delete clean.summary
    if (cluster.severity !== undefined && !isObject(cluster.severity)) delete clean.severity
    out.push(clean)
  }
  return out
}

export interface ClusterSource {
  clusterId: string
  /** Members in the snapshot (not capped), part of the cache key. */
  memberCount: number
  /** First CLUSTER_SOURCE_ARTICLES members with clipped fields. */
  articles: Article[]
  /** Usable stored summary; when set, no generation is needed. */
  storedSummary?: string
}

function toSourceArticle(article: Article): Article {
  return {
    id: clipText(article.id, 200),
    title: clipText(article.title, SOURCE_TITLE_MAX_CHARS),
    description: typeof article.description === 'string' ? article.description : undefined,
    content: typeof article.content === 'string' ? article.content : undefined,
    url: clipText(article.url, SOURCE_URL_MAX_CHARS),
    urlToImage: '',
    publishedAt: clipText(article.publishedAt, 40),
    source: { name: clipText(article.source?.name, SOURCE_NAME_MAX_CHARS), url: '' },
    category: clipText(article.category, 100),
  }
}

export function resolveClusterSource(snapshot: HomepageData, id: string): ClusterSource | null {
  const cluster = wellFormedClusters(snapshot).find((c) => typeof c.id === 'string' && c.id === id)
  const members = cluster?.articles || []
  if (!cluster || members.length === 0) return null
  return {
    clusterId: id,
    memberCount: members.length,
    articles: members.slice(0, CLUSTER_SOURCE_ARTICLES).map(toSourceArticle),
    storedSummary: isUsableClusterSummary(cluster.summary) ? cluster.summary : undefined,
  }
}

export interface CategorySource {
  /** Server-computed payload id, the same one CategorySummary computes. */
  id: string
  content: string
  /** Stored digest for this topic; when set, no generation is needed. */
  storedDigest?: string
}

/** `topic` is '' (the whole-day view) or a TOPIC_KEYWORDS key, validated by the caller. */
export function resolveCategorySource(
  snapshot: HomepageData,
  topic: string
): CategorySource | null {
  const isTrending = topic === ''
  const all = wellFormedClusters(snapshot)
  const clusters = isTrending ? all : filterByTopic(all, [], topic).clusters
  const payload = buildCategorySummaryPayload(
    isTrending ? TRENDING_CATEGORY_LABEL : topic,
    clusters,
    [],
    CATEGORY_PAYLOAD_OPTIONS
  )
  if (!payload) return null
  const digest = snapshot.dailyDigest
  return {
    id: payload.id,
    content: clipText(payload.content, CATEGORY_CONTENT_MAX_CHARS),
    storedDigest:
      isTrending && typeof digest === 'string' && shouldPersistSummaryToCache(digest)
        ? digest
        : undefined,
  }
}
