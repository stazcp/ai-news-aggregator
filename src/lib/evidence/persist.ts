import { createHash } from 'crypto'
import { Article } from '@/types'
import { ENV_DEFAULTS, envInt } from '@/lib/config/env'
import { getSql } from './db'
import { embedTexts } from './embeddings'
import { articleSourceSlug } from './sourceSlug'
import { sliceWholeCodePoints, stripUnstorable } from '@/lib/utils/codePoints'

export interface PersistResult {
  fetched: number
  inserted: number
  chunksEmbedded: number
  skippedExisting: number
}

const CHUNK_MAX_CHARS = 1200
const CHUNK_OVERLAP_CHARS = 150
// Storage diet: embeddings + the HNSW index dominate DB size and scale with
// chunk count, so cap chunks per article. The first two chunks (~2.2k chars,
// title + lead) carry the retrieval signal at this scale; body overflow past
// that rarely matters and articles.body keeps the full text canon anyway.
const MAX_CHUNKS_PER_ARTICLE = 2

// Slim raw_json contract: article metadata the thesis-tracker needs beyond the
// dedicated columns (image + original source object). Body text lives ONLY in
// articles.body — content/description are dropped here by design.
// sourceType/videoId keep a YouTube video identifiable as a video once stored
// (absent on RSS articles; JSON serialization drops the undefined keys).
const SLIM_RAW_KEYS = [
  'id',
  'title',
  'url',
  'urlToImage',
  'imageWidth',
  'imageHeight',
  'publishedAt',
  'source',
  'category',
  'sourceType',
  'videoId',
] as const
const SLIM_SOURCE_KEYS = ['name', 'url'] as const

// Partial source: stored raw_json predating the contract may lack source keys.
export type SlimRawJson = Omit<Pick<Article, (typeof SLIM_RAW_KEYS)[number]>, 'source'> & {
  source: Partial<Article['source']>
}

/** Projects an article (or a previously stored raw_json) to the slim contract. */
export function slimRawJson(article: Article): SlimRawJson {
  return {
    id: article.id,
    title: article.title,
    url: article.url,
    urlToImage: article.urlToImage,
    imageWidth: article.imageWidth,
    imageHeight: article.imageHeight,
    publishedAt: article.publishedAt,
    source: { name: article.source?.name, url: article.source?.url },
    category: article.category,
    sourceType: article.sourceType,
    videoId: article.videoId,
  }
}

/** True when a stored raw_json object already matches the slim contract. */
export function isSlimRawJson(raw: unknown): boolean {
  // jsonb null / scalars / arrays pass a SQL `raw_json IS NOT NULL` filter but
  // aren't slimmable objects — report them as "already slim" so callers skip
  // instead of crashing or rewriting garbage to an empty shape.
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return true
  const rec = raw as Record<string, unknown>
  const keys = Object.keys(rec) as (keyof SlimRawJson)[]
  if (!keys.every((k) => (SLIM_RAW_KEYS as readonly string[]).includes(k))) return false
  const source = rec.source
  if (source === null || source === undefined) return true
  if (typeof source !== 'object') return false
  return Object.keys(source).every((k) => (SLIM_SOURCE_KEYS as readonly string[]).includes(k))
}

// Shared with scripts/backfill-source-slugs.ts so a re-slug matches ingest
export { articleSourceSlug }

export function contentHash(article: Article): string {
  return createHash('sha256').update(article.url.trim()).digest('hex')
}

// Lives in the dependency-free codePoints module so the cache store can use it
export { stripUnstorable }

/**
 * Strips lone surrogates from every free-text field of an article, once, at the
 * boundary where feed data enters persistence.
 *
 * Sanitizing per-param does not scale: raw_json alone carries six fields, and
 * missing any one of them reproduces the original outage with a different error
 * string. Normalizing the Article itself makes every downstream param — bare
 * text, jsonb, and chunk text alike — safe by construction.
 *
 * Applied before contentHash so the dedupe key matches the url actually stored.
 */
export function sanitizeArticleText(a: Article): Article {
  const clean = (v: string | undefined) => (v === undefined ? undefined : stripUnstorable(v))
  return {
    ...a,
    id: stripUnstorable(a.id),
    title: stripUnstorable(a.title),
    description: clean(a.description),
    content: clean(a.content),
    url: stripUnstorable(a.url),
    urlToImage: stripUnstorable(a.urlToImage ?? ''),
    // Unvalidated: the published_at COLUMN goes through toDate(), but
    // slimRawJson stores this field verbatim, so raw_json receives whatever
    // the feed's <pubDate> said — straight onto the ::jsonb path.
    publishedAt: stripUnstorable(a.publishedAt),
    category: stripUnstorable(a.category),
    summary: clean(a.summary),
    videoId: clean(a.videoId),
    source: {
      ...a.source,
      name: stripUnstorable(a.source?.name ?? ''),
      url: stripUnstorable(a.source?.url ?? ''),
    },
  }
}

export function chunkText(text: string): string[] {
  // Strip before collapsing whitespace, not after: removing a half-character
  // from between two spaces would otherwise leave a double space behind.
  const clean = stripUnstorable(text).replace(/\s+/g, ' ').trim()
  if (!clean) return []
  if (clean.length <= CHUNK_MAX_CHARS) return [clean]
  const chunks: string[] = []
  let start = 0
  while (start < clean.length && chunks.length < MAX_CHUNKS_PER_ARTICLE) {
    const slice = sliceWholeCodePoints(clean, start, Math.min(start + CHUNK_MAX_CHARS, clean.length))
    // Trimming a one-code-unit window can empty it. Unreachable at the
    // current chunk size, but an empty chunk would be embedded and stored.
    if (slice) chunks.push(slice)
    start += CHUNK_MAX_CHARS - CHUNK_OVERLAP_CHARS
  }
  return chunks
}

export function articleBody(article: Article): string {
  const parts = [...new Set([article.description, article.content].filter(Boolean) as string[])]
  // Drop any part fully contained in a longer one (description is often the
  // lead paragraph of content) — keep the longer text, never the shorter.
  // A truncated lead ("…" / "..." appended, e.g. a video's card blurb) is
  // dropped when a full (non-truncated) part starts with its text before the
  // ellipsis, or contains it verbatim (as on RSS feeds that repeat the
  // teaser inside the content markup); the full text always wins.
  const ELLIPSIS = /(?:…|\.\.\.)$/
  const isTruncated = (p: string) => ELLIPSIS.test(p)
  const core = (p: string) => p.replace(ELLIPSIS, '').trimEnd()
  const covers = (q: string, p: string): boolean => {
    if (isTruncated(p)) return !isTruncated(q) && (q.startsWith(core(p)) || q.includes(p))
    // Strictly longer, so a full text never loses to its own truncated copy
    if (isTruncated(q)) return core(q).length > p.length && core(q).includes(p)
    return q.includes(p)
  }
  const kept = parts.filter((p) => !parts.some((q) => q !== p && covers(q, p)))
  return kept.join('\n\n').trim() || article.title
}

// Clamps to ingest time so a feed's future date can't skew max(published_at)
// anchored windows. Missing/invalid keeps the old fallback (now).
export function toDate(value: string, now: Date = new Date()): string {
  const d = new Date(value)
  if (isNaN(d.getTime())) return now.toISOString()
  return (d > now ? now : d).toISOString()
}

// Batched: each INSERT carries ~200 rows of ~5KB embedding literals, keeping
// individual Neon HTTP requests well under request-size limits.
async function insertChunks(
  rows: { articleId: string; index: number; text: string }[],
  batchSize = 200
): Promise<void> {
  const sql = getSql()
  let start = 0
  while (start < rows.length) {
    let end = Math.min(start + batchSize, rows.length)
    // Never split one article's chunks across batches: a crash between
    // batches would leave it partially chunked, and backfill only revisits
    // articles with zero chunks.
    while (end < rows.length && rows[end].articleId === rows[end - 1].articleId) end++
    const batch = rows.slice(start, end)
    const embeddings = await embedTexts(batch.map((c) => c.text))
    await sql`
      INSERT INTO article_chunks (article_id, chunk_index, text, embedding)
      SELECT a, i, t, e::vector
      FROM unnest(
        ${batch.map((c) => c.articleId)}::text[],
        ${batch.map((c) => c.index)}::int[],
        ${batch.map((c) => c.text)}::text[],
        ${embeddings.map((e) => `[${e.join(',')}]`)}::text[]
      ) AS x(a, i, t, e)
      ON CONFLICT (article_id, chunk_index) DO NOTHING
    `
    start = end
  }
}

/**
 * Days of articles, counted back from the newest published_at, that chunk
 * backfill may embed. CHUNK_WINDOW_DAYS overrides; non-positive values fall
 * back to the default so a typo can never unbound the backfill.
 */
export function chunkWindowDays(): number {
  const days = envInt('CHUNK_WINDOW_DAYS', ENV_DEFAULTS.chunkWindowDays)
  return days > 0 ? days : ENV_DEFAULTS.chunkWindowDays
}

/**
 * Embeds chunks for articles that have none — recovers from runs that
 * crashed between the article insert and the chunk insert.
 *
 * Bounded to the last chunkWindowDays() of DATA: published_at >=
 * max(published_at) - N days. After a TRUNCATE article_chunks every article
 * has zero chunks, so an unbounded backfill would re-embed the whole archive
 * and refill the DB. The anchor is the newest article, not now(), so the
 * window still holds the latest articles when ingest has stalled. Older
 * articles stay unchunked; their full text remains in articles.body.
 */
export async function backfillMissingChunks(batchSize = 200): Promise<number> {
  const sql = getSql()
  const windowDays = chunkWindowDays()
  // Whitespace-only articles yield no chunks and would be re-selected forever;
  // excluding them per run guarantees every pass makes progress.
  const unchunkable: string[] = []
  let total = 0
  for (;;) {
    const missing = await sql`
      SELECT a.id, a.title, a.body FROM articles a
      LEFT JOIN article_chunks c ON c.article_id = a.id
      WHERE c.id IS NULL AND NOT (a.id = ANY(${unchunkable}))
        AND a.published_at >= (SELECT max(published_at) FROM articles)
          - make_interval(days => ${windowDays}::int)
      LIMIT ${batchSize}
    `
    if (missing.length === 0) return total
    const rows: { articleId: string; index: number; text: string }[] = []
    for (const article of missing) {
      const chunks = chunkText(`${article.title}\n\n${article.body}`)
      if (chunks.length === 0) unchunkable.push(article.id as string)
      chunks.forEach((text, index) => rows.push({ articleId: article.id as string, index, text }))
    }
    await insertChunks(rows)
    total += rows.length
  }
}

/**
 * Appends new articles (deduped by content_hash) and their embedded chunks
 * to the evidence DB. Existing articles are never mutated (append-only canon).
 */
export async function persistArticles(articles: Article[]): Promise<PersistResult> {
  const sql = getSql()
  const result: PersistResult = {
    fetched: articles.length,
    inserted: 0,
    chunksEmbedded: 0,
    skippedExisting: 0,
  }
  if (articles.length === 0) return result

  // Dedup within the batch, then against the DB
  const byHash = new Map<string, Article>()
  for (const raw of articles) {
    // Normalize once, here: every param below (bare text, jsonb, chunk text)
    // derives from this object, so one strip makes all of them safe.
    const a = sanitizeArticleText(raw)
    if (a.url) byHash.set(contentHash(a), a)
  }
  const hashes = [...byHash.keys()]
  const existing = await sql`
    SELECT content_hash FROM articles WHERE content_hash = ANY(${hashes})
  `
  const existingHashes = new Set(existing.map((r) => r.content_hash as string))
  const fresh = [...byHash.entries()].filter(([h]) => !existingHashes.has(h))
  result.skippedExisting = byHash.size - fresh.length
  if (fresh.length === 0) return result

  const inserted = await sql`
    INSERT INTO articles (source, url, title, category, published_at, body, raw_json, content_hash)
    SELECT s, u, t, c, p::timestamptz, b, r::jsonb, h
    FROM unnest(
      ${fresh.map(([, a]) => articleSourceSlug(a))}::text[],
      ${fresh.map(([, a]) => a.url)}::text[],
      ${fresh.map(([, a]) => a.title)}::text[],
      ${fresh.map(([, a]) => a.category)}::text[],
      ${fresh.map(([, a]) => toDate(a.publishedAt))}::text[],
      ${fresh.map(([, a]) => articleBody(a))}::text[],
      ${fresh.map(([, a]) => JSON.stringify(slimRawJson(a)))}::text[],
      ${fresh.map(([h]) => h)}::text[]
    ) AS x(s, u, t, c, p, b, r, h)
    ON CONFLICT (content_hash) DO NOTHING
    RETURNING id, content_hash
  `
  result.inserted = inserted.length
  const idByHash = new Map(inserted.map((r) => [r.content_hash as string, r.id as string]))

  // Chunk + embed only what was actually inserted
  const chunkRows: { articleId: string; index: number; text: string }[] = []
  for (const [hash, article] of fresh) {
    const articleId = idByHash.get(hash)
    if (!articleId) continue
    const chunks = chunkText(`${article.title}\n\n${articleBody(article)}`)
    chunks.forEach((text, index) => chunkRows.push({ articleId, index, text }))
  }
  await insertChunks(chunkRows)
  result.chunksEmbedded = chunkRows.length
  return result
}
