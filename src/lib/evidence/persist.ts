import { createHash } from 'crypto'
import { Article } from '@/types'
import { getSql } from './db'
import { embedTexts } from './embeddings'
import { articleSourceSlug } from './sourceSlug'
import { sliceWholeCodePoints, stripUnstorable } from '@/lib/utils/codePoints'
import {
  cleanHtml,
  cleanSnippet,
  firstHtmlTag,
  hasHtmlTag,
  htmlToText,
  isCleanText,
  naiveText,
  normalizeWhitespace,
} from './cleanText'

export interface PersistResult {
  fetched: number
  inserted: number
  chunksEmbedded: number
  skippedExisting: number
  /** UTF-8 bytes of clean body text in the rows actually inserted this run. */
  bodyBytes: number
}

const CHUNK_MAX_CHARS = 1200
const CHUNK_OVERLAP_CHARS = 150
// Storage diet: embeddings + the HNSW index dominate DB size and scale with
// chunk count, so cap chunks per article. The first two chunks (~2.2k chars,
// title + lead) carry the retrieval signal at this scale; body overflow past
// that rarely matters and articles.body keeps the full text canon anyway.
const MAX_CHUNKS_PER_ARTICLE = 2

// Slim raw_json contract: ONLY what no column already holds. id/title/url/
// publishedAt/category are columns (or derived from them) and body text lives
// in articles.body, so raw_json keeps the image (url + dimensions), the
// original source object (articles.source is a lossy slug — see sourceSlug.ts)
// and, for YouTube items, sourceType/videoId so a video stays a video.
// Empty values are omitted: every reader falls back to '' / the column.
// Readers: src/lib/homepage/dbHomepage.ts (mapArticleRow),
// src/lib/evidence/clusterInput.ts, src/lib/evidence/storySummaries.ts,
// scripts/backfill-source-slugs.ts.
const SLIM_RAW_KEYS = [
  'urlToImage',
  'imageWidth',
  'imageHeight',
  'source',
  'sourceType',
  'videoId',
] as const

// Partial source: stored raw_json predating the contract may lack source keys.
export type SlimRawJson = Partial<
  Omit<Pick<Article, (typeof SLIM_RAW_KEYS)[number]>, 'source'> & {
    source: Partial<Article['source']>
  }
>

const present = (v: unknown): boolean => v !== undefined && v !== null && v !== ''

/**
 * Projects an article (or a previously stored raw_json) to the slim contract.
 * Returns null when nothing is left to keep (stored as SQL NULL).
 */
export function slimRawJson(article: Partial<Article> | null | undefined): SlimRawJson | null {
  if (!article || typeof article !== 'object') return null
  const out: Record<string, unknown> = {}
  if (present(article.urlToImage)) out.urlToImage = article.urlToImage
  if (typeof article.imageWidth === 'number') out.imageWidth = article.imageWidth
  if (typeof article.imageHeight === 'number') out.imageHeight = article.imageHeight
  const src = article.source && typeof article.source === 'object' ? article.source : undefined
  const source: Record<string, unknown> = {}
  if (src && present(src.name)) source.name = src.name
  if (src && present(src.url)) source.url = src.url
  if (Object.keys(source).length > 0) out.source = source
  if (present(article.sourceType)) out.sourceType = article.sourceType
  if (present(article.videoId)) out.videoId = article.videoId
  return Object.keys(out).length > 0 ? (out as SlimRawJson) : null
}

/** The serialized raw_json parameter for an INSERT/UPDATE (null → SQL NULL). */
export function slimRawJsonParam(article: Partial<Article> | null | undefined): string | null {
  const slim = slimRawJson(article)
  return slim === null ? null : JSON.stringify(slim)
}

// Order-insensitive comparison: jsonb does not preserve key order.
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`
  if (v && typeof v === 'object') {
    const rec = v as Record<string, unknown>
    return `{${Object.keys(rec)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(rec[k])}`)
      .join(',')}}`
  }
  return JSON.stringify(v)
}

/** True when a stored raw_json value already equals its slim projection. */
export function isSlimRawJson(raw: unknown): boolean {
  // jsonb null / scalars / arrays pass a SQL `raw_json IS NOT NULL` filter but
  // aren't slimmable objects — report them as "already slim" so callers skip
  // instead of crashing or rewriting garbage to an empty shape.
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return true
  const slim = slimRawJson(raw as Partial<Article>)
  return slim !== null && canonical(slim) === canonical(raw)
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

// A teaser cut short: "…", "...", or WordPress's "[…]" / "[...]" excerpt tail
const TRUNCATION = /\s*(?:\[\s*(?:…|\.\.\.)\s*\]|…|\.\.\.)$/
// A truncated teaser's text may sit anywhere in the full text once it is this long
const TEASER_CONTAINMENT_MIN_CHARS = 40
// Comparison form only, whitespace-free: a feed's plain snippet and its
// cleaned HTML put line breaks and spaces in different places around tags,
// so containment ignores whitespace entirely.
const key = (p: string) => p.replace(/\s+/g, '')
const LINE_COVER_MAX_LINES = 1000
const LINE_COVER_MAX_CHARS = 600_000

interface Part {
  clean: string
  key: string
  /** Came from a part with real HTML tags */
  html: boolean
  /** key of the naive (rss-parser style) text of an HTML part, else '' */
  naive: string
  truncated: boolean
  /** key of the text before the ellipsis (truncated parts) */
  core: string
}

function makePart(clean: string, html: boolean, naive = ''): Part {
  const truncated = TRUNCATION.test(clean)
  return {
    clean,
    key: key(clean),
    html,
    naive,
    truncated,
    core: truncated ? key(clean.replace(TRUNCATION, '')) : '',
  }
}

/** Text `p` (a teaser when truncated) appears in `text`. */
function within(text: string, p: { key: string; truncated: boolean; core: string }): boolean {
  if (!text) return false
  if (text.includes(p.key)) return true
  if (!p.truncated || !p.core) return false
  return text.startsWith(p.core) || (p.core.length >= TEASER_CONTAINMENT_MIN_CHARS && text.includes(p.core))
}

/**
 * Lines of a tagless part that the HTML part does not already hold (in its
 * clean text, or in its naive text, which also has the script/style text a
 * snippet carries). Null when the part is too large to compare line by line.
 */
function uncoveredLines(snippet: Part, html: Part): string[] | null {
  const lines = snippet.clean.split('\n')
  if (lines.length > LINE_COVER_MAX_LINES) return null
  if (html.key.length > LINE_COVER_MAX_CHARS || html.naive.length > LINE_COVER_MAX_CHARS) return null
  return lines.filter((line) => {
    const p = makePart(line, false)
    if (!p.key) return false
    return !within(html.key, p) && !within(html.naive, p)
  })
}

const REPEAT_CHECK_MAX_LINES = 3000
// A half must be a real passage, not a short line that legitimately repeats
const REPEAT_MIN_LINES = 2
const REPEAT_MIN_CHARS = 150

/**
 * Text that is the same passage twice over (a feed's copy appended to itself)
 * keeps one copy. Each half must be >= 2 lines and >= 150 characters.
 */
export function dropRepeatedHalf(text: string): string {
  const lines = text.split('\n')
  if (lines.length < 2 * REPEAT_MIN_LINES || lines.length > REPEAT_CHECK_MAX_LINES) return text
  if (text.length < 2 * REPEAT_MIN_CHARS) return text
  const keys = lines.map(key)
  const total = keys.reduce((n, k) => n + k.length, 0)
  let acc = 0
  for (let k = 1; k < lines.length; k++) {
    acc += keys[k - 1].length
    if (acc * 2 > total) break
    if (k < REPEAT_MIN_LINES || lines.length - k < REPEAT_MIN_LINES) continue
    if (lines.slice(0, k).join('\n').length < REPEAT_MIN_CHARS) continue
    if (acc * 2 === total && keys.slice(0, k).join('') === keys.slice(k).join('')) {
      return lines.slice(0, k).join('\n')
    }
  }
  return text
}

/**
 * Cleans raw feed parts and joins them, keeping the lead once.
 *
 * A tagless part (the feed snippet) beside an HTML part keeps only the lines
 * the HTML text does not already hold — text that came out of HTML elements
 * is preferred, so a snippet that also carries embed script text never wins
 * over the clean article. Remaining parts drop when another covers them: it
 * contains them, or (for a truncated teaser) starts with or contains its text
 * before the ellipsis. The full text always wins over its own truncated copy.
 */
function joinKeepingLeadOnce(rawParts: (string | undefined)[], label?: string): string {
  let parts: Part[] = []
  for (const raw of rawParts) {
    if (!raw) continue
    const html = hasHtmlTag(raw)
    const clean = dropRepeatedHalf(html ? cleanHtml(raw, label) : cleanSnippet(raw, undefined, label))
    if (!clean || parts.some((p) => p.key === key(clean))) continue
    parts.push(makePart(clean, html, html ? key(naiveText(raw)) : ''))
  }

  const htmlParts = parts.filter((p) => p.html)
  if (htmlParts.length === 1) {
    const h = htmlParts[0]
    parts = parts.flatMap((p) => {
      if (p.html) return [p]
      // An escaped copy of the HTML part ("a &lt;i&gt;CBS&lt;/i&gt; report"):
      // read as HTML, every line is already in the HTML part. A tag mention
      // in real prose does not match this way, because the HTML part shows it.
      if (hasHtmlTag(p.clean)) {
        const asHtml = cleanHtml(p.clean)
        if (asHtml && uncoveredLines(makePart(asHtml, false), h)?.length === 0) return []
      }
      const extra = uncoveredLines(p, h)
      if (extra === null) return [p]
      if (extra.length === 0) return []
      return extra.length === p.clean.split('\n').length ? [p] : [makePart(extra.join('\n'), false)]
    })
  }

  const covers = (q: Part, p: Part): boolean => {
    if (p.truncated) return !q.truncated && (within(q.key, p) || within(q.naive, p))
    // Strictly longer, so a full text never loses to its own truncated copy
    if (q.truncated) return q.core.length > p.key.length && q.core.includes(p.key)
    return within(q.key, p) || (q.naive.length > p.key.length && within(q.naive, p))
  }
  // Greedy, longest first: a part survives unless an already-kept part covers
  // it. Never "drop every part some other part covers" — two parts can cover
  // each other, and both would go. A teaser ranks by its text before the
  // ellipsis, after a full text of the same length, so the full text is kept.
  const rank = (p: Part) => (p.truncated ? p.core.length - 0.5 : p.key.length)
  const kept = new Set<Part>()
  for (const p of [...parts].sort((a, b) => rank(b) - rank(a))) {
    if (![...kept].some((q) => covers(q, p))) kept.add(p)
  }
  // Original order: the lead (description) stays first when both are kept
  return parts
    .filter((p) => kept.has(p))
    .map((p) => p.clean)
    .join('\n')
    .trim()
}

/** Title as a last-resort body (body is NOT NULL), cleaned the same way. */
function titleBody(title: string | undefined): string {
  return htmlToText(title) || normalizeWhitespace(title ?? '')
}

/**
 * The stored article body: plain text of the feed's description and content
 * (cleanHtml / cleanSnippet), with the lead kept once.
 */
export function articleBody(article: Article): string {
  return (
    joinKeepingLeadOnce([article.description, article.content], article.url) || titleBody(article.title)
  )
}

// Blank-line splits tried on a tagless stored body (each costs one clean)
const MAX_TAGLESS_SPLITS = 50

/**
 * The cleaned form of a body stored before ingest cleaned text
 * (scripts/compact-storage.ts). Old bodies are `description + "\n\n" +
 * content`, with the plain snippet first and the HTML second, so the split is
 * taken at the last blank line before the first tag; both halves then go
 * through the same lead-once join as ingest. A body that starts with HTML and
 * ends with a tagless part after a blank line (a feed's escaped copy of the
 * same markup) is split there. A tagless body is split at the blank line whose
 * halves are equal once cleaned (the same text stored twice, differing only in
 * entities); otherwise it is cleaned whole.
 *
 * Rows the backfill has cleaned are stamped (body_format = 1) and never passed
 * here again. A body already in clean form (isCleanText) is returned as is,
 * which covers clean rows ingested before the stamp column existed.
 */
export function compactStoredBody(body: string, title: string, label?: string): string {
  if (isCleanText(body)) return body
  let parts: string[] = [body]
  const firstTag = firstHtmlTag(body)
  if (firstTag > 0 && body.lastIndexOf('\n\n', firstTag) > 0) {
    const boundary = body.lastIndexOf('\n\n', firstTag)
    parts = [body.slice(0, boundary), body.slice(boundary + 2)]
  } else if (firstTag >= 0) {
    const boundary = body.lastIndexOf('\n\n')
    if (boundary > firstTag && !hasHtmlTag(body.slice(boundary + 2))) {
      parts = [body.slice(0, boundary), body.slice(boundary + 2)]
    }
  } else {
    let tried = 0
    for (let at = body.indexOf('\n\n'); at > 0 && tried < MAX_TAGLESS_SPLITS; at = body.indexOf('\n\n', at + 2)) {
      const head = body.slice(0, at)
      const tail = body.slice(at + 2)
      // Equal-after-cleaning halves have similar lengths; skip the rest cheaply
      if (Math.min(head.length, tail.length) < 0.5 * Math.max(head.length, tail.length)) continue
      tried++
      const a = key(cleanSnippet(head, undefined, label))
      if (a && a === key(cleanSnippet(tail, undefined, label))) {
        parts = [head]
        break
      }
    }
  }
  return joinKeepingLeadOnce(parts, label) || titleBody(title)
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
 * Vector retention, in days of DATA: chunks (text + embedding) are kept only
 * for articles published within this many days of the newest published_at.
 * Chunks are derived data — re-creatable from articles.body — so pruning them
 * loses nothing the archive cannot rebuild. CHUNK_RETENTION_DAYS overrides.
 */
export const DEFAULT_CHUNK_RETENTION_DAYS = 7
/**
 * Floor for CHUNK_RETENTION_DAYS. Clustering reads the stored vectors of the
 * last 48 hours (fix/story-quality), so retention must always cover that
 * window with a day to spare, whatever the env says.
 */
export const MIN_CHUNK_RETENTION_DAYS = 3
/** Ceiling for CHUNK_RETENTION_DAYS: vectors are the fastest-growing data. */
export const MAX_CHUNK_RETENTION_DAYS = 365

/** Strict whole-number env value (/^\d+$/), or null when unset or malformed. */
function envWholeNumber(name: string): number | null {
  const raw = process.env[name]?.trim()
  if (!raw || !/^\d+$/.test(raw)) return null
  const value = Number(raw)
  return Number.isSafeInteger(value) ? value : null
}

/**
 * Days of chunks kept: CHUNK_RETENTION_DAYS when it is a whole number >= 1,
 * clamped to [MIN_CHUNK_RETENTION_DAYS, MAX_CHUNK_RETENTION_DAYS]; otherwise
 * the default (7), so a typo can never prune everything.
 */
export function chunkRetentionDays(): number {
  const days = envWholeNumber('CHUNK_RETENTION_DAYS')
  if (days === null || days < 1) return DEFAULT_CHUNK_RETENTION_DAYS
  return Math.min(Math.max(days, MIN_CHUNK_RETENTION_DAYS), MAX_CHUNK_RETENTION_DAYS)
}


/**
 * Days of articles, counted back from the newest published_at, that chunk
 * backfill may embed. Never wider than chunkRetentionDays(): a wider window
 * would re-embed chunks that pruneExpiredChunks deletes on the same run.
 * CHUNK_WINDOW_DAYS may only narrow it; non-positive values are ignored.
 */
export function chunkWindowDays(): number {
  const retention = chunkRetentionDays()
  const days = envWholeNumber('CHUNK_WINDOW_DAYS')
  return days !== null && days > 0 ? Math.min(days, retention) : retention
}

export interface PruneResult {
  deleted: number
  retentionDays: number
}

/**
 * Deletes article_chunks rows (text + embedding) of articles published more
 * than chunkRetentionDays() before the newest article. Anchored on
 * LEAST(max(published_at), now()), like backfillMissingChunks and the insert:
 * a stalled ingest never empties the window, a future-dated row never moves
 * it, and the passes agree on one cutoff: backfill embeds
 * `published_at >= cutoff`, this deletes `published_at < cutoff`.
 *
 * Batched so each DELETE stays a small statement; each batch strictly shrinks
 * the matching set, so the loop terminates. Articles are never touched.
 */
export async function pruneExpiredChunks(
  batchSize = 2000,
  log: (line: string) => void = (line) => console.log(line)
): Promise<PruneResult> {
  const sql = getSql()
  const retentionDays = chunkRetentionDays()
  let deleted = 0
  for (;;) {
    const [row] = await sql`
      WITH doomed AS (
        SELECT c.id FROM article_chunks c
        JOIN articles a ON a.id = c.article_id
        WHERE a.published_at < LEAST((SELECT max(published_at) FROM articles), now())
          - make_interval(days => ${retentionDays}::int)
        LIMIT ${batchSize}
      ), gone AS (
        DELETE FROM article_chunks WHERE id IN (SELECT id FROM doomed) RETURNING 1
      )
      SELECT count(*)::int AS n FROM gone
    `
    const n = Number(row?.n ?? 0)
    deleted += n
    if (n > 0) log(`  pruned ${deleted} chunks older than ${retentionDays} days so far…`)
    if (n < batchSize) break
  }
  return { deleted, retentionDays }
}

/**
 * Embeds chunks for articles that have none — recovers from runs that
 * crashed between the article insert and the chunk insert.
 *
 * Bounded to the last chunkWindowDays() of DATA: published_at >=
 * LEAST(max(published_at), now()) - N days. After a TRUNCATE article_chunks
 * every article has zero chunks, so an unbounded backfill would re-embed the
 * whole archive and refill the DB. The anchor is the newest article (never
 * later than now()), so the window still holds the latest articles when
 * ingest has stalled. Older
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
        AND a.published_at >= LEAST((SELECT max(published_at) FROM articles), now())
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

/** articles.body_format for a body stored as clean text (migration 008); NULL = not cleaned. */
export const BODY_FORMAT_CLEAN = 1

let bodyFormatColumn: boolean | null = null

/**
 * Whether articles.body_format exists (migration 008 applied). Checked once
 * per process; the code ships before the migration is applied, so writers
 * leave the column out until it exists. A failed check is not cached.
 */
export async function hasBodyFormatColumn(): Promise<boolean> {
  if (bodyFormatColumn !== null) return bodyFormatColumn
  const rows = await getSql()`
    SELECT 1 AS present FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'articles' AND column_name = 'body_format'
  `
  bodyFormatColumn = rows.length > 0
  return bodyFormatColumn
}

/** Test hook: forget the cached column check. */
export function resetBodyFormatColumnCheck(): void {
  bodyFormatColumn = null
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
    bodyBytes: 0,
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

  // Built once: the body is both stored and chunked, and cleaning is not free
  const bodies = fresh.map(([, a]) => articleBody(a))
  const retentionDays = chunkRetentionDays()
  // in_window: the article is inside the chunk retention window, so its chunks
  // would survive this run's prune. An old item a feed re-surfaces is stored
  // but not embedded (pruneExpiredChunks would delete its chunks straight
  // away). The subquery reads the pre-insert snapshot; an empty table → true.
  const stamp = await hasBodyFormatColumn()
  const cols = {
    s: fresh.map(([, a]) => articleSourceSlug(a)),
    u: fresh.map(([, a]) => a.url),
    t: fresh.map(([, a]) => a.title),
    c: fresh.map(([, a]) => a.category),
    p: fresh.map(([, a]) => toDate(a.publishedAt)),
    r: fresh.map(([, a]) => slimRawJsonParam(a)),
    h: fresh.map(([h]) => h),
  }
  // Same statement either way; body_format (migration 008) only when it exists
  const inserted = stamp
    ? await sql`
    INSERT INTO articles (source, url, title, category, published_at, body, raw_json, content_hash, body_format)
    SELECT s, u, t, c, p::timestamptz, b, r::jsonb, h, ${BODY_FORMAT_CLEAN}::smallint
    FROM unnest(
      ${cols.s}::text[], ${cols.u}::text[], ${cols.t}::text[], ${cols.c}::text[],
      ${cols.p}::text[], ${bodies}::text[], ${cols.r}::text[], ${cols.h}::text[]
    ) AS x(s, u, t, c, p, b, r, h)
    ON CONFLICT (content_hash) DO NOTHING
    RETURNING id, content_hash, octet_length(body) AS body_bytes,
      coalesce(published_at >= LEAST((SELECT max(published_at) FROM articles), now())
        - make_interval(days => ${retentionDays}::int), true) AS in_window
  `
    : await sql`
    INSERT INTO articles (source, url, title, category, published_at, body, raw_json, content_hash)
    SELECT s, u, t, c, p::timestamptz, b, r::jsonb, h
    FROM unnest(
      ${cols.s}::text[], ${cols.u}::text[], ${cols.t}::text[], ${cols.c}::text[],
      ${cols.p}::text[], ${bodies}::text[], ${cols.r}::text[], ${cols.h}::text[]
    ) AS x(s, u, t, c, p, b, r, h)
    ON CONFLICT (content_hash) DO NOTHING
    RETURNING id, content_hash, octet_length(body) AS body_bytes,
      coalesce(published_at >= LEAST((SELECT max(published_at) FROM articles), now())
        - make_interval(days => ${retentionDays}::int), true) AS in_window
  `
  result.inserted = inserted.length
  result.bodyBytes = inserted.reduce((sum, r) => sum + (Number(r.body_bytes) || 0), 0)
  const insertedByHash = new Map(
    inserted.map((r) => [r.content_hash as string, { id: r.id as string, inWindow: r.in_window !== false }])
  )

  // Chunk + embed only what was actually inserted, and only inside the window
  const chunkRows: { articleId: string; index: number; text: string }[] = []
  fresh.forEach(([hash, article], i) => {
    const row = insertedByHash.get(hash)
    if (!row || !row.inWindow) return
    const chunks = chunkText(`${article.title}\n\n${bodies[i]}`)
    chunks.forEach((text, index) => chunkRows.push({ articleId: row.id, index, text }))
  })
  await insertChunks(chunkRows)
  result.chunksEmbedded = chunkRows.length
  return result
}
