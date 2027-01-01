import { unstable_cache } from 'next/cache'
import { getSql } from '../evidence/db'
import { HOMEPAGE_CACHE_TAG } from './cacheTag'
import { getCachedData, getDurableData, setCachedData, setCachedSummaryIfAbsent } from '../cache'
import { buildCategorySummaryPayload, filterByTopic, getCacheTtl, topicForCategory } from '../utils'
import { getSummaryCacheKey, shouldPersistSummaryToCache } from '../ai/summaryCache'
import { TOPIC_KEYWORDS, matchesTopic } from '../topics'
import { linkRelatedClusters } from '../clustering/textCluster'
import { PHOTO_VERDICTS_KEY } from '../images/photoVerdict'
import type { HomepageData } from './types'
import { Article, StoryCluster } from '@/types'
import { readStoredMediaFields } from '../youtube/constants'
import { STORY_WINDOW_HOURS, fetchHomepageClusterRows } from './storySelection'

// Stories younger than STORY_WINDOW_HOURS (by cluster last_seen_at / article
// published_at) are shown; the story choice and order live in storySelection.
const UNCLUSTERED_LIMIT = 100
// Trending topics derive from entity mentions over the last 24h
const TRENDING_ENTITY_POOL = 40
const TRENDING_TOPIC_LIMIT = 12
const DESCRIPTION_MAX_CHARS = 300
// Only the description prefix is ever rendered; fetching full bodies for ~400
// rows moved megabytes per read. Headroom over DESCRIPTION_MAX_CHARS covers
// whitespace collapsing.
const BODY_FETCH_CHARS = 600
// Per-instance memo: the fallback path when the shared Next data cache is
// unavailable (outside a Next request) or bypassed (oversized value).
const DB_MEMO_KEY = 'homepage-db-result'
const DB_MEMO_TTL_SECONDS = 300
/**
 * A shared-cache build reuses this instance's memo when it is younger than
 * this, so a shared write that does not land cannot cost a full DB read on
 * every request.
 */
export const BUILD_MEMO_REUSE_MS = 60_000
// Longer-lived per-instance copy served only when a DB read throws or times
// out; every successful read on this instance (shared or memory path) feeds it.
const DB_LAST_GOOD_KEY = 'homepage-db-last-good'
const DB_LAST_GOOD_TTL_SECONDS = 86400
const DB_LAST_GOOD_MARKER = 'homepage-db-last-good-written'
const DB_LAST_GOOD_REFRESH_SECONDS = 3600

// Digest rows using these categories describe the whole day, not a single topic
const TRENDING_DIGEST_CATEGORIES = new Set(['trending', 'all', 'today', 'overall'])
const TRENDING_DIGEST_LABEL = "Today's top stories"

interface ArticleRow {
  cluster_id?: string
  id: string
  title: string
  url: string
  source: string
  category: string | null
  published_at: string | Date
  body: string | null
  raw_json: unknown
}

interface EntityRow {
  name: string
  type: string
  article_count: number
}

interface DigestRow {
  category: string
  digest_date: string | Date
  digest: unknown
}

/** Slim raw_json contract — rely only on these keys (body text lives in articles.body). */
interface SlimRawJson {
  urlToImage?: string
  imageWidth?: number
  imageHeight?: number
  source?: { name?: string; url?: string }
  category?: string
  sourceType?: unknown
  videoId?: unknown
}

function toIso(value: string | Date | null | undefined): string {
  const d = value ? new Date(value) : new Date()
  return isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString()
}

function toUtcDateString(value: string | Date): string {
  if (typeof value === 'string') return value.slice(0, 10)
  return value.toISOString().slice(0, 10)
}

/** Builds a UI Article from an articles row, using only the slim raw_json keys. */
export function mapArticleRow(row: ArticleRow): Article {
  const raw = (row.raw_json && typeof row.raw_json === 'object' ? row.raw_json : {}) as SlimRawJson
  const body = (row.body || '').replace(/\s+/g, ' ').trim()
  const description =
    body.length > DESCRIPTION_MAX_CHARS
      ? `${body.slice(0, DESCRIPTION_MAX_CHARS - 3)}...`
      : body || undefined
  return {
    id: row.id,
    title: row.title,
    description,
    url: row.url,
    urlToImage: typeof raw.urlToImage === 'string' ? raw.urlToImage : '',
    imageWidth: typeof raw.imageWidth === 'number' ? raw.imageWidth : undefined,
    imageHeight: typeof raw.imageHeight === 'number' ? raw.imageHeight : undefined,
    publishedAt: toIso(row.published_at),
    source: raw.source?.name
      ? { name: raw.source.name, url: raw.source.url || '' }
      : { name: row.source, url: '' },
    category: row.category || raw.category || '',
    // raw_json is stored data: only a known sourceType, and a well-formed
    // videoId on a video, come back; absent keys stay absent (RSS rows unchanged)
    ...readStoredMediaFields(raw),
  }
}

/**
 * Maps trending entities (theme/company/geography, ranked by distinct-article count)
 * into the existing topic taxonomy the TrendingTopicsBar consumes. The client
 * re-scores and hides topics without clusters, exactly as with the legacy path.
 */
export function mapTrendingTopics(
  entityRows: EntityRow[],
  limit = TRENDING_TOPIC_LIMIT
): string[] {
  const counts = new Map<string, number>()
  for (const row of entityRows) {
    const name = (row.name || '').trim()
    if (!name) continue
    const articleCount = Number(row.article_count) || 0
    for (const topic of Object.keys(TOPIC_KEYWORDS)) {
      if (matchesTopic(topic, name)) {
        counts.set(topic, (counts.get(topic) || 0) + articleCount)
      }
    }
  }
  // Always return the FULL taxonomy like the legacy generator — the client
  // hides topics without clusters, so dropping unmatched topics here would
  // silently delete working navigation (entity names rarely contain topic
  // keywords). Entity signal only decides the order of the leading topics.
  const ranked = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([topic]) => topic)
    .slice(0, limit)
  return [...new Set([...ranked, ...Object.keys(TOPIC_KEYWORDS)])]
}

/** Keeps one digest row per category, preferring today's UTC date over yesterday's. */
export function pickLatestDigests(rows: DigestRow[], todayUtc: string): DigestRow[] {
  const byCategory = new Map<string, DigestRow>()
  for (const row of rows) {
    const existing = byCategory.get(row.category)
    if (
      !existing ||
      (toUtcDateString(existing.digest_date) !== todayUtc &&
        toUtcDateString(row.digest_date) === todayUtc)
    ) {
      byCategory.set(row.category, row)
    }
  }
  return [...byCategory.values()]
}

function resolveDigestTopic(category: string): { label: string; isTrending: boolean } {
  const normalized = category.trim().toLowerCase()
  if (!normalized || TRENDING_DIGEST_CATEGORIES.has(normalized)) {
    return { label: TRENDING_DIGEST_LABEL, isTrending: true }
  }
  if (TOPIC_KEYWORDS[category]) {
    return { label: category, isTrending: false }
  }
  // Map DB category names ('World News', 'Environment') onto the taxonomy topic
  // the UI actually clicks, using the same alias table filterByTopic uses —
  // keyword matching describes article text, not category names, so it would
  // seed the digest under a key the client never requests.
  return { label: topicForCategory(category) || category, isTrending: false }
}

/**
 * The whole-day digest the default "Summary of the Day" renders directly, so
 * opening it needs no /api/summarize round trip (whose cache key is a hash of
 * the exact article ids shown). 'trending' wins over the other aliases, then
 * today over yesterday. Returns the digest JSON text, or undefined.
 */
export function pickDailyDigest(digests: DigestRow[], todayUtc: string): string | undefined {
  const candidates = digests
    .filter((row) => TRENDING_DIGEST_CATEGORIES.has(row.category.trim().toLowerCase()))
    .sort(
      (a, b) =>
        Number(toUtcDateString(b.digest_date) === todayUtc) -
          Number(toUtcDateString(a.digest_date) === todayUtc) ||
        Number(b.category === 'trending') - Number(a.category === 'trending') ||
        a.category.localeCompare(b.category)
    )
  for (const row of candidates) {
    const text = typeof row.digest === 'string' ? row.digest : JSON.stringify(row.digest)
    if (shouldPersistSummaryToCache(text)) return text
  }
  return undefined
}

/**
 * One digest per UI label. Several categories can resolve to one topic
 * ('World' and 'World News'), so the pick is deterministic: today's digest
 * beats yesterday's, then the exact topic name wins, then alphabetical order.
 */
function digestsByLabel(digests: DigestRow[], todayUtc: string): Map<string, DigestRow> {
  const isToday = (row: DigestRow) => toUtcDateString(row.digest_date) === todayUtc
  const byLabel = new Map<string, DigestRow>()
  for (const row of [...digests].sort((a, b) => a.category.localeCompare(b.category))) {
    const { label } = resolveDigestTopic(row.category)
    const existing = byLabel.get(label)
    if (!existing) byLabel.set(label, row)
    else if (isToday(row) && !isToday(existing)) byLabel.set(label, row)
    else if (row.category === label && isToday(row) === isToday(existing)) byLabel.set(label, row)
  }
  return byLabel
}

const digestText = (row: DigestRow): string =>
  typeof row.digest === 'string' ? row.digest : JSON.stringify(row.digest)

/** Usable stored digests by UI topic, so opening a topic needs no request. */
export function pickTopicDigests(digests: DigestRow[], todayUtc: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [label, row] of digestsByLabel(digests, todayUtc)) {
    if (resolveDigestTopic(row.category).isTrending) continue
    const text = digestText(row)
    if (shouldPersistSummaryToCache(text)) out[label] = text
  }
  return out
}

/**
 * Seeds the summary cache /api/summarize reads, so persisted digests are
 * served without a Groq call. Uses the payload id resolveCategorySource
 * computes (buildCategorySummaryPayload over the same clusters and options).
 */
async function seedCategoryDigestCaches(
  storyClusters: StoryCluster[],
  digests: DigestRow[],
  todayUtc: string
): Promise<void> {
  const ttl = getCacheTtl()
  const byLabel = digestsByLabel(digests, todayUtc)
  // First digest per key wins, as in the label loop's order
  const seeds = new Map<string, string>()
  for (const row of byLabel.values()) {
    const { label, isTrending } = resolveDigestTopic(row.category)
    const clusters = isTrending
      ? storyClusters
      : filterByTopic(storyClusters, [], label).clusters
    // Must mirror summarySources' CATEGORY_PAYLOAD_OPTIONS exactly
    const payload = buildCategorySummaryPayload(label, clusters, [], {
      maxClusters: 4,
      maxArticlesPerCluster: 2,
      maxStandaloneArticles: 0,
    })
    if (!payload) continue
    const text = digestText(row)
    if (!shouldPersistSummaryToCache(text)) continue
    const key = getSummaryCacheKey('category', payload.id)
    if (!seeds.has(key)) seeds.set(key, text)
  }
  // Never clobber a live summary at a key: seeding runs on every memo miss
  // (~5 min), and an on-demand summary there is at least as fresh. One
  // statement per key, in parallel; write failures are logged by the cache module.
  await Promise.all(
    [...seeds].map(([key, text]) => setCachedSummaryIfAbsent(key, text, ttl))
  )
}

/** The pictures work without these, so a failed read is not an error. */
async function readPhotoVerdicts(): Promise<HomepageData['photoVerdicts']> {
  try {
    const stored = (await getDurableData(PHOTO_VERDICTS_KEY)) as HomepageData['photoVerdicts'] | null
    return stored ?? undefined
  } catch (error) {
    console.warn('⚠️ Photo verdicts unavailable:', error)
    return undefined
  }
}

/**
 * Assembles the HomepageData shape the UI expects from Postgres.
 * Returns null when the DB holds no recent stories or articles. Throws on DB
 * errors, so a failure can never be mistaken for (or cached as) an empty homepage.
 */
export async function getHomepageDataFromDb(): Promise<HomepageData | null> {
  const sql = getSql()

  // Every window below is measured back from the newest row in the DB, not
  // from the clock. With a healthy pipeline the two are the same instant. When
  // ingest stalls, a clock-anchored window empties, and the previous fallback
  // (drop the time filter, order by score) served the highest-scoring stories
  // of the whole archive: after a 22-day outage the page led with stories from
  // two months earlier. Anchoring on the data serves the last 48h that exist.
  const anchorRows = (await sql`
    SELECT (SELECT max(last_seen_at) FROM story_clusters) AS last_updated,
           (SELECT max(published_at) FROM articles) AS newest_article
  `) as { last_updated: string | Date | null; newest_article?: string | Date | null }[]
  const lastUpdated = anchorRows[0]?.last_updated
  // No clusters at all; the UI renders clusters only.
  if (!lastUpdated) return null
  const clusterAnchor = toIso(lastUpdated)
  const articleAnchor = anchorRows[0]?.newest_article
    ? toIso(anchorRows[0].newest_article)
    : clusterAnchor
  const dataDayUtc = clusterAnchor.slice(0, 10)

  const ageHours = (Date.now() - new Date(clusterAnchor).getTime()) / 3_600_000
  if (ageHours > STORY_WINDOW_HOURS) {
    console.warn(
      `⚠️ Newest story is ${Math.round(ageHours)}h old — serving the ${STORY_WINDOW_HOURS}h ` +
        'before it. The ingest pipeline is likely failing.'
    )
  }

  const clusterRows = await fetchHomepageClusterRows(sql, clusterAnchor)

  // Nothing below can change the outcome once there are no clusters (the UI
  // renders clusters only), so stop before four more queries.
  if (clusterRows.length === 0) return null

  const clusterIds = clusterRows.map((row) => row.id)

  const memberRows = (await sql`
    SELECT ca.cluster_id, a.id, a.title, a.url, a.source, a.category,
           a.published_at, left(a.body, ${BODY_FETCH_CHARS}) AS body, a.raw_json
    FROM cluster_articles ca
    JOIN articles a ON a.id = ca.article_id
    WHERE ca.cluster_id = ANY(${clusterIds})
    ORDER BY a.published_at DESC
  `) as ArticleRow[]

  const unclusteredRows = (await sql`
    SELECT a.id, a.title, a.url, a.source, a.category, a.published_at,
           left(a.body, ${BODY_FETCH_CHARS}) AS body, a.raw_json
    FROM articles a
    WHERE a.published_at > ${articleAnchor}::timestamptz - interval '1 hour' * ${STORY_WINDOW_HOURS}
      AND NOT EXISTS (
        SELECT 1 FROM cluster_articles ca
        WHERE ca.article_id = a.id AND ca.cluster_id = ANY(${clusterIds})
      )
    ORDER BY a.published_at DESC
    LIMIT ${UNCLUSTERED_LIMIT}
  `) as ArticleRow[]

  const entityRows = (await sql`
    SELECT e.name, e.type, COUNT(DISTINCT ae.article_id)::int AS article_count
    FROM article_entities ae
    JOIN entities e ON e.id = ae.entity_id
    JOIN articles a ON a.id = ae.article_id
    WHERE a.published_at > ${articleAnchor}::timestamptz - interval '24 hours'
      AND e.type IN ('theme', 'company', 'geography')
    GROUP BY e.name, e.type
    ORDER BY article_count DESC, e.name ASC
    LIMIT ${TRENDING_ENTITY_POOL}
  `) as EntityRow[]

  // digest_date as text: the driver parses DATE columns to a JS Date at LOCAL
  // midnight, which shifts the day on any server not running in UTC.
  const digestRows = (await sql`
    SELECT category, to_char(digest_date, 'YYYY-MM-DD') AS digest_date, digest
    FROM category_digests
    WHERE digest_date IN (${dataDayUtc}::date, ${dataDayUtc}::date - 1)
  `) as DigestRow[]

  const membersByCluster = new Map<string, Article[]>()
  for (const row of memberRows) {
    const clusterId = row.cluster_id as string
    const list = membersByCluster.get(clusterId) || []
    list.push(mapArticleRow(row))
    membersByCluster.set(clusterId, list)
  }

  const storyClusters: StoryCluster[] = []
  for (const row of clusterRows) {
    const articles = membersByCluster.get(row.id) || []
    if (articles.length === 0) continue
    const imageUrls = Array.isArray(row.image_urls)
      ? row.image_urls.filter((u): u is string => typeof u === 'string' && u.length > 0)
      : []
    storyClusters.push({
      id: row.id,
      clusterTitle: row.title,
      articleIds: articles.map((a) => a.id),
      articles,
      summary: row.summary || undefined,
      shortSummary: row.short_summary?.trim() || undefined,
      imageUrls: imageUrls.length > 0 ? imageUrls : undefined,
      // The read-time rank the page is ordered by (storyRanking), not the
      // stored write-time score, so anything that re-sorts by score agrees.
      score:
        typeof row.rank_score === 'number'
          ? row.rank_score
          : typeof row.score === 'number'
            ? row.score
            : undefined,
      severity:
        row.severity_level != null || row.severity_label
          ? { level: row.severity_level ?? 0, label: row.severity_label || 'Other' }
          : undefined,
    })
  }

  // The homepage UI renders story clusters only, so an empty cluster set means
  // the DB pipeline hasn't produced stories yet.
  if (storyClusters.length === 0) {
    return null
  }

  // Related-coverage pills and the related-story modal are gated on
  // relatedClusterIds; the legacy path fills it via the same helper, which
  // returns a new array rather than mutating in place.
  const articleMap = new Map<string, Article>()
  for (const cluster of storyClusters) {
    for (const article of cluster.articles || []) articleMap.set(article.id, article)
  }
  const linkedClusters = linkRelatedClusters(storyClusters, articleMap)

  const unclusteredArticles = unclusteredRows.map(mapArticleRow)

  const latestDigests = pickLatestDigests(digestRows, dataDayUtc)
  const homepageData: HomepageData = {
    storyClusters: linkedClusters,
    unclusteredArticles,
    rateLimitMessage: null,
    topics: mapTrendingTopics(entityRows),
    lastUpdated: clusterAnchor,
    dailyDigest: pickDailyDigest(latestDigests, dataDayUtc),
    topicDigests: pickTopicDigests(latestDigests, dataDayUtc),
    photoVerdicts: await readPhotoVerdicts(),
  }

  try {
    // Seed from the exact array served, so the payload id matches what the
    // client computes.
    await seedCategoryDigestCaches(linkedClusters, latestDigests, dataDayUtc)
  } catch (error) {
    console.warn('⚠️ Failed to seed category digest caches from DB:', error)
  }

  return homepageData
}

// The DB read in progress on this instance; concurrent memo misses share it,
// including after a request has stopped waiting for it.
let pendingRead: PendingRead | null = null
/** How long one request waits for the DB read before serving the last-good copy. */
export const DB_BUILD_TIMEOUT_MS = 15_000
/** A read still pending after this is no longer shared, so a new one can start. */
export const DB_READ_ABANDON_MS = 120_000

/** Rejects after `ms`; the promise itself keeps running. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`DB homepage read timed out after ${ms} ms`)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

type PendingRead = { promise: Promise<HomepageData | null>; startedAt: number }

/** The per-instance memo: the last DB read and when it started (null data = empty DB). */
interface MemoEntry {
  builtAt: number
  data: HomepageData | null
}

function isMemoEntry(value: unknown): value is MemoEntry {
  const entry = value as MemoEntry | null
  return !!entry && typeof entry === 'object' && typeof entry.builtAt === 'number' && 'data' in entry
}

async function readMemo(): Promise<MemoEntry | null> {
  const value = await getCachedData(DB_MEMO_KEY)
  return isMemoEntry(value) ? value : null
}

/**
 * Starts the DB read, or returns the one already pending. A read that finishes
 * after its requests timed out still fills the memo and the last-good copy,
 * unless a newer read has replaced it (it was abandoned).
 */
function sharedDbRead(): PendingRead {
  const now = Date.now()
  if (pendingRead && now - pendingRead.startedAt < DB_READ_ABANDON_MS) return pendingRead
  const entry: PendingRead = {
    startedAt: now,
    promise: getHomepageDataFromDb().then(async (fresh) => {
      // An abandoned read must not overwrite what a newer read stored
      if (pendingRead !== entry) return fresh
      try {
        await storeFreshHomepage(fresh, entry.startedAt)
      } catch (error) {
        // Cache writes must not be able to discard a good read.
        console.warn('⚠️ Failed to memoize DB homepage:', error)
      }
      return fresh
    }),
  }
  entry.promise
    .catch(() => {}) // waiters handle the rejection; nobody may be waiting any more
    .finally(() => {
      if (pendingRead === entry) pendingRead = null
    })
  pendingRead = entry
  return entry
}

/** The DB read through this instance's shared pending read and its timeout. */
function readFromDb(): Promise<HomepageData | null> {
  const read = sharedDbRead()
  // Measured from the read's start, so a request joining a slow read falls back at once
  const remaining = Math.max(0, DB_BUILD_TIMEOUT_MS - (Date.now() - read.startedAt))
  return withTimeout(read.promise, remaining)
}

/** This instance's last good snapshot, or `error` rethrown when there is none. */
async function lastGoodOrThrow(error: unknown): Promise<HomepageData> {
  // A transient Neon blip must not blank the page. Failures are never memoized.
  const lastGood = (await getCachedData(DB_LAST_GOOD_KEY)) as HomepageData | null
  if (!lastGood) throw error
  console.warn('⚠️ DB homepage read failed; serving last known good snapshot:', error)
  return lastGood
}

/**
 * Memoized DB read (5 min TTL, per-instance memory). Empty results are
 * memoized too; DB errors are not. Concurrent misses on one instance share a
 * single read; a request falls back to the last-good copy once the read has
 * run DB_BUILD_TIMEOUT_MS.
 */
export async function getMemoDbHomepage(): Promise<HomepageData | null> {
  return (await memoryPath()).data
}

/**
 * A served snapshot. `degraded` marks a fallback copy (this instance's
 * last-good, or a shared entry past the staleness cap) that must not be
 * cached downstream as if it were fresh.
 */
export interface HomepageSnapshot {
  data: HomepageData | null
  degraded: boolean
}

async function memoryPath(): Promise<HomepageSnapshot> {
  const memo = await readMemo()
  if (memo) return { data: memo.data, degraded: false }
  try {
    return { data: await readFromDb(), degraded: false }
  } catch (error) {
    return { data: await lastGoodOrThrow(error), degraded: true }
  }
}

async function storeFreshHomepage(fresh: HomepageData | null, builtAt: number): Promise<void> {
  const memo: MemoEntry = { builtAt, data: fresh }
  await setCachedData(DB_MEMO_KEY, memo, DB_MEMO_TTL_SECONDS)
  if (fresh) await rememberLastGood(fresh)
}

/**
 * Refreshes the fallback copy at most hourly — the snapshot is ~450KB, and
 * rewriting it on every 5-minute memo miss is pure write bandwidth.
 */
async function rememberLastGood(data: HomepageData): Promise<void> {
  if (await getCachedData(DB_LAST_GOOD_MARKER)) return
  await setCachedData(DB_LAST_GOOD_KEY, data, DB_LAST_GOOD_TTL_SECONDS)
  await setCachedData(DB_LAST_GOOD_MARKER, '1', DB_LAST_GOOD_REFRESH_SECONDS)
}

// ---------------------------------------------------------------------------
// Shared cache: the Next data cache (on Vercel, shared by every instance).

export { HOMEPAGE_CACHE_TAG }
export const HOMEPAGE_CACHE_REVALIDATE_SECONDS = 300
/**
 * A shared entry older than this is not served: the request rebuilds through
 * the memory path instead. unstable_cache is stale-while-revalidate with no
 * hard expiry, so without this a stuck entry (revalidations failing, or a
 * long quiet period) could serve old news indefinitely.
 */
export const HOMEPAGE_MAX_STALENESS_MS = 30 * 60_000
/**
 * Next's data cache refuses entries over 2 MB. Values over this threshold
 * (serialized bytes) are not cached there; the memory path serves them.
 */
export const HOMEPAGE_SHARED_CACHE_MAX_BYTES = 1_500_000
/** After an oversized build, this instance skips the shared cache this long. */
const OVERSIZE_BYPASS_MS = DB_MEMO_TTL_SECONDS * 1000

interface SharedHomepageEntry {
  /** Epoch ms when the snapshot's DB read started. */
  generatedAt: number
  data: HomepageData
}

/** Thrown inside the cached function so the value is not stored; never escapes getCachedDbHomepage. */
class UncacheableHomepageError extends Error {
  constructor(
    readonly reason: 'empty' | 'oversize',
    readonly data: HomepageData | null
  ) {
    super(`Homepage snapshot not cached (${reason})`)
    this.name = 'UncacheableHomepageError'
  }
}

/** A DB failure inside the cached function, kept apart from cache-layer failures. */
class HomepageBuildError extends Error {
  constructor(readonly original: unknown) {
    super(original instanceof Error ? original.message : String(original))
    this.name = 'HomepageBuildError'
  }
}

let sharedCacheBypassUntil = 0
// When this instance last built a value too large for the shared cache; any
// shared entry generated before it is known to be superseded.
let lastOversizeAt = 0
let oversizeLogged = false

async function buildSharedEntry(): Promise<SharedHomepageEntry> {
  const memo = await readMemo()
  let generatedAt: number
  let data: HomepageData | null
  // An empty memo is reused for its whole TTL (an empty result is never
  // stored in the shared cache, so nothing is lost); a non-empty one only
  // while it is younger than BUILD_MEMO_REUSE_MS.
  if (memo && (memo.data === null || Date.now() - memo.builtAt < BUILD_MEMO_REUSE_MS)) {
    generatedAt = memo.builtAt
    data = memo.data
  } else {
    generatedAt = Date.now()
    try {
      data = await readFromDb()
    } catch (error) {
      throw new HomepageBuildError(error)
    }
  }
  // An empty homepage is never stored in the shared cache: throwing keeps the
  // previous entry (if any) and the memory path serves the empty result.
  if (!data) throw new UncacheableHomepageError('empty', null)
  const entry: SharedHomepageEntry = { generatedAt, data }
  const bytes = Buffer.byteLength(JSON.stringify(entry), 'utf8')
  if (bytes > HOMEPAGE_SHARED_CACHE_MAX_BYTES) {
    lastOversizeAt = Date.now()
    sharedCacheBypassUntil = lastOversizeAt + OVERSIZE_BYPASS_MS
    if (!oversizeLogged) {
      oversizeLogged = true
      console.warn(
        `⚠️ Homepage snapshot is ${bytes} bytes (limit ${HOMEPAGE_SHARED_CACHE_MAX_BYTES}); ` +
          'serving it from per-instance memory instead of the shared cache.'
      )
    }
    throw new UncacheableHomepageError('oversize', data)
  }
  return entry
}

// Previews and production (and each preview branch) never share an entry
const SHARED_KEY_PARTS = [
  'homepage-db-v1',
  process.env.VERCEL_ENV,
  process.env.VERCEL_GIT_COMMIT_REF,
].filter((part): part is string => !!part)

const readSharedEntry = unstable_cache(buildSharedEntry, SHARED_KEY_PARTS, {
  revalidate: HOMEPAGE_CACHE_REVALIDATE_SECONDS,
  tags: [HOMEPAGE_CACHE_TAG],
})

function isSharedEntry(value: unknown): value is SharedHomepageEntry {
  const entry = value as SharedHomepageEntry | null
  return (
    !!entry &&
    typeof entry.generatedAt === 'number' &&
    !!entry.data &&
    Array.isArray(entry.data.storyClusters)
  )
}

/** Epoch ms of a snapshot's newest story; NaN when missing or invalid. */
const dataTime = (data: HomepageData | null | undefined) => Date.parse(data?.lastUpdated ?? '')

/**
 * The homepage snapshot every caller serves (page, /api/homepage,
 * /api/summarize). Read from the shared Next data cache (revalidated every
 * 5 min, tag `homepage`); entries older than HOMEPAGE_MAX_STALENESS_MS are
 * rebuilt instead of served. Falls back to the per-instance memory path when
 * the shared cache is unavailable or the value is too large for it. Throws
 * only when the DB failed and no fallback exists.
 */
export async function getCachedDbHomepage(): Promise<HomepageData | null> {
  return (await getHomepageSnapshot()).data
}

/** As getCachedDbHomepage, plus whether the value is a degraded fallback copy. */
export async function getHomepageSnapshot(): Promise<HomepageSnapshot> {
  if (Date.now() < sharedCacheBypassUntil) return memoryPath()

  let entry: unknown
  try {
    entry = await readSharedEntry()
  } catch (error) {
    // empty -> null (no shared entry exists); oversize -> the value just built
    if (error instanceof UncacheableHomepageError) return { data: error.data, degraded: false }
    if (error instanceof HomepageBuildError) {
      const memo = await readMemo()
      if (memo) return { data: memo.data, degraded: false }
      return { data: await lastGoodOrThrow(error.original), degraded: true }
    }
    // The cache layer itself failed (e.g. outside a Next request)
    return memoryPath()
  }

  if (!isSharedEntry(entry)) {
    console.warn('⚠️ Shared homepage cache entry is malformed; using the memory path')
    return memoryPath()
  }
  const ageMs = Date.now() - entry.generatedAt
  if (ageMs <= HOMEPAGE_MAX_STALENESS_MS) {
    if (ageMs > HOMEPAGE_CACHE_REVALIDATE_SECONDS * 1000) {
      // Past its revalidate window, the entry may have been superseded by a
      // value that could not be stored (oversized) or whose write was lost.
      // Serve what this instance knows is newer, so content does not flap.
      if (lastOversizeAt > entry.generatedAt) return memoryPath()
      const memo = await readMemo()
      if (memo?.data && memo.builtAt > entry.generatedAt) return { data: memo.data, degraded: false }
    }
    try {
      await rememberLastGood(entry.data)
    } catch (error) {
      console.warn('⚠️ Failed to store the last-good homepage copy:', error)
    }
    return { data: entry.data, degraded: false }
  }

  console.warn(
    `⚠️ Shared homepage entry is ${Math.round(ageMs / 60_000)} min old ` +
      `(cap ${HOMEPAGE_MAX_STALENESS_MS / 60_000} min); rebuilding`
  )
  try {
    const memo = await readMemo()
    const data = memo ? memo.data : await readFromDb()
    // An empty DB past the cap: the entry still beats a blank page
    return data ? { data, degraded: false } : { data: entry.data, degraded: true }
  } catch (error) {
    // Nothing fresh: serve the newer of the over-age entry and last-good
    const lastGood = (await getCachedData(DB_LAST_GOOD_KEY)) as HomepageData | null
    const useLastGood = !!lastGood && dataTime(lastGood) > dataTime(entry.data)
    console.warn(
      `⚠️ Rebuild failed; serving the ${useLastGood ? 'last-good copy' : 'over-age shared entry'}:`,
      error
    )
    return { data: useLastGood ? lastGood : entry.data, degraded: true }
  }
}

/** Test hook: clears the oversize bypass and its log-once flag. */
export function resetSharedHomepageCacheStateForTests(): void {
  sharedCacheBypassUntil = 0
  lastOversizeAt = 0
  oversizeLogged = false
}
