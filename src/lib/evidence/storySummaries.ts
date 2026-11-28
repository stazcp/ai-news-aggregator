import { Article } from '@/types'
import { summarizeCategoryDigest, summarizeClusterWithShort } from '@/lib/ai/groq'
import { getSql } from './db'
import { stripUnstorable } from './persist'

export interface SummaryRunResult {
  summariesGenerated: number
  digestsGenerated: number
  groqCalls: number
}

export interface SummaryCandidate {
  id: string
  score: number | null
  summary: string | null
  summaryArticleCount: number | null
  memberCount: number
  category: string | null
}

/** At most this many long-form story summaries per run. */
const MAX_SUMMARIES_PER_RUN = 20
/** At most this many category digests per run. */
const MAX_DIGESTS_PER_RUN = 6
/** Hard ceiling on Groq calls per run (summaries + trending digest + category digests). */
const MAX_GROQ_CALLS = MAX_SUMMARIES_PER_RUN + 1 + MAX_DIGESTS_PER_RUN
/** Regenerate a summary once the story has grown by this factor since it was written. */
const GROWTH_FACTOR = 1.5
/** Token bounds for summary prompts: articles per story and body chars per article. */
const SUMMARY_ARTICLE_CAP = 12
const SUMMARY_BODY_CHARS = 700
/** Stories per category folded into a digest prompt. */
const DIGEST_STORY_CAP = 8
/**
 * Category key of the whole-day digest. The homepage's default (no-topic)
 * "Summary of the Day" reads this row (dbHomepage TRENDING_DIGEST_CATEGORIES).
 */
export const TRENDING_DIGEST_CATEGORY = 'trending'

/** Placeholder strings the Groq helpers return instead of throwing. */
const UNUSABLE_SUMMARIES = new Set([
  'Summary not available',
  'Summary could not be generated.',
  'An error occurred while generating the cluster summary.',
])

/**
 * Serializes a digest with every string field stripped of lone surrogates.
 *
 * The strip must happen BEFORE serialization, not after. Since ES2019
 * ("well-formed JSON.stringify") a lone surrogate is emitted as the six ASCII
 * characters \ud83d, so the serialized text contains no surrogate code units
 * at all and stripping it matches nothing — while Postgres still rejects that
 * escape at the ::jsonb cast. A replacer also reaches nested takeaways.
 */
export function serializeDigest(digest: unknown): string {
  return JSON.stringify(digest, (_k, v) => (typeof v === 'string' ? stripUnstorable(v) : v))
}

/** Postgres undefined_column: the short_summary migration has not been applied yet. */
function isMissingColumnError(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === '42703'
}

/**
 * Parses a digest reply into the stored shape, or null when it is unusable.
 *
 * The digest is requested as JSON. Treating unparseable text as the lede
 * meant a truncated fragment ('{"lede": "Markets slid as central') was
 * persisted verbatim and shown to readers — and ON CONFLICT DO NOTHING
 * pinned it for the rest of the UTC day. Skip instead: a missing digest
 * costs one category for one day and is retried, a bad one is stuck.
 */
export function parseDigestForStorage(
  digestText: string
): { lede: string; takeaways: string[] } | null {
  try {
    const parsed = JSON.parse(digestText) as { lede?: unknown; takeaways?: unknown }
    // Sanitize BEFORE the emptiness check, not after: stripping can empty a
    // lede that passed the guard, and ON CONFLICT DO NOTHING would pin that
    // empty row for the rest of the UTC day.
    const lede = typeof parsed?.lede === 'string' ? stripUnstorable(parsed.lede) : ''
    if (lede.trim().length === 0) return null
    return {
      lede,
      // Narrowed to strings: a JSON.stringify replacer can rewrite values
      // but never KEYS, so a nested object could smuggle an unstorable
      // character through serializeDigest in a property name. Strings make
      // that unrepresentable — and the read path already discards
      // non-string takeaways, so nothing is lost by filtering here.
      takeaways: (Array.isArray(parsed.takeaways) ? parsed.takeaways : []).filter(
        (t): t is string => typeof t === 'string'
      ),
    }
  } catch {
    return null
  }
}

function isUsableSummary(summary: string | undefined): summary is string {
  return !!summary && !UNUSABLE_SUMMARIES.has(summary.trim())
}

/** Numeric-aware compare so 'st-9' sorts before 'st-10' (deterministic ties). */
function compareStoryIds(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true })
}

/**
 * Stories that need a (re)generated summary: none stored yet, or the member
 * set grew materially since the stored one was written. Best score first.
 */
export function selectStoriesForSummary(
  candidates: SummaryCandidate[],
  limit = MAX_SUMMARIES_PER_RUN
): string[] {
  return candidates
    .filter(
      (c) =>
        c.summary === null || c.memberCount >= GROWTH_FACTOR * (c.summaryArticleCount ?? 0)
    )
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || compareStoryIds(a.id, b.id))
    .slice(0, limit)
    .map((c) => c.id)
}

/**
 * Top categories among this run's stories: most stories first, then best
 * score, then name — deterministic for a given snapshot.
 */
export function selectDigestCategories(
  candidates: { category: string | null; score: number | null }[],
  limit = MAX_DIGESTS_PER_RUN
): string[] {
  const byCategory = new Map<string, { count: number; bestScore: number }>()
  for (const c of candidates) {
    if (!c.category) continue
    const entry = byCategory.get(c.category) || { count: 0, bestScore: -Infinity }
    entry.count++
    entry.bestScore = Math.max(entry.bestScore, c.score ?? 0)
    byCategory.set(c.category, entry)
  }
  return [...byCategory.entries()]
    .sort(
      ([nameA, a], [nameB, b]) =>
        b.count - a.count || b.bestScore - a.bestScore || nameA.localeCompare(nameB)
    )
    .slice(0, limit)
    .map(([name]) => name)
}

interface MemberRow {
  id: string
  title: string
  body: string
  url: string
  published_at: string
  source: string
  raw_json: { source?: { name?: string; url?: string }; urlToImage?: string } | null
}

/** Shape a DB article row for the existing Groq summarize prompt. */
function toSummaryArticle(row: MemberRow): Article {
  return {
    id: row.id,
    title: row.title,
    description: (row.body || '').slice(0, SUMMARY_BODY_CHARS),
    url: row.url,
    urlToImage: row.raw_json?.urlToImage || '',
    publishedAt: new Date(row.published_at).toISOString(),
    source: {
      name: row.raw_json?.source?.name || row.source,
      url: row.raw_json?.source?.url || '',
    },
    category: '',
  }
}

/**
 * Generates long-form summaries for the highest-scored stories touched this
 * run, plus one digest per top category per UTC day. Bounded Groq usage
 * (MAX_GROQ_CALLS); skips gracefully when GROQ_API_KEY is absent and stops
 * (without throwing) when the API rate/spend limit is hit.
 */
export async function generateSummaries(storyIds: string[]): Promise<SummaryRunResult> {
  const result: SummaryRunResult = { summariesGenerated: 0, digestsGenerated: 0, groqCalls: 0 }
  if (storyIds.length === 0) return result
  if (!process.env.GROQ_API_KEY) {
    console.warn('⚠️ GROQ_API_KEY is not set — skipping story summaries and category digests')
    return result
  }
  const sql = getSql()

  const rows = await sql`
    SELECT sc.id, sc.score, sc.summary, sc.summary_article_count, sc.category,
           count(ca.article_id)::int AS member_count
    FROM story_clusters sc
    LEFT JOIN cluster_articles ca ON ca.cluster_id = sc.id
    WHERE sc.id = ANY(${storyIds})
    GROUP BY sc.id
  `
  const candidates: SummaryCandidate[] = rows.map((r) => ({
    id: r.id as string,
    score: r.score as number | null,
    summary: r.summary as string | null,
    summaryArticleCount: r.summary_article_count as number | null,
    memberCount: r.member_count as number,
    category: r.category as string | null,
  }))
  const memberCountById = new Map(candidates.map((c) => [c.id, c.memberCount]))

  // ---- Long-form story summaries ----
  for (const storyId of selectStoriesForSummary(candidates)) {
    if (result.groqCalls >= MAX_GROQ_CALLS) break
    const members = (await sql`
      SELECT a.id, a.title, a.body, a.url, a.published_at, a.source, a.raw_json
      FROM cluster_articles ca
      JOIN articles a ON a.id = ca.article_id
      WHERE ca.cluster_id = ${storyId}
      ORDER BY a.published_at DESC
      LIMIT ${SUMMARY_ARTICLE_CAP}
    `) as unknown as MemberRow[]
    if (members.length === 0) continue
    let pair: Awaited<ReturnType<typeof summarizeClusterWithShort>>
    try {
      result.groqCalls++
      // One call yields both the long paragraph and the one-sentence card
      // line. It throws on rate/spend limits (never returns headline filler),
      // and the catch below stops the run.
      pair = await summarizeClusterWithShort(members.map(toSummaryArticle), {
        articles: SUMMARY_ARTICLE_CAP,
        chars: SUMMARY_BODY_CHARS,
      })
    } catch (error) {
      console.warn('⚠️ Groq limit reached during story summaries; stopping this run.', error)
      return result
    }
    if (!pair || !isUsableSummary(pair.long)) continue
    const summary = stripUnstorable(pair.long)
    const shortSummary = pair.short ? stripUnstorable(pair.short) || null : null
    const articleCount = memberCountById.get(storyId) ?? members.length
    try {
      await sql`
        UPDATE story_clusters SET
          summary = ${summary},
          short_summary = ${shortSummary},
          summary_generated_at = now(),
          summary_article_count = ${articleCount}
        WHERE id = ${storyId}
      `
    } catch (error) {
      // Code can deploy before migration 005; keep writing the long form.
      if (!isMissingColumnError(error)) throw error
      await sql`
        UPDATE story_clusters SET
          summary = ${summary},
          summary_generated_at = now(),
          summary_article_count = ${articleCount}
        WHERE id = ${storyId}
      `
    }
    result.summariesGenerated++
  }

  // ---- Daily digests: the whole-day 'trending' one first, then per category ----
  // The trending digest is what the default "Summary of the Day" opens; it
  // goes first so a call cap never starves it in favour of a topic digest,
  // and it is regenerated every run (upsert) so it tracks the day instead of
  // freezing at the first run after 00:00 UTC. Category digests stay
  // write-once per UTC day.
  const digestDate = new Date().toISOString().slice(0, 10) // UTC date, matches the PK
  const categories = [TRENDING_DIGEST_CATEGORY, ...selectDigestCategories(candidates)]
  const existingRows = await sql`
    SELECT category FROM category_digests
    WHERE digest_date = ${digestDate} AND category = ANY(${categories})
  `
  const existing = new Set(existingRows.map((r) => r.category as string))
  for (const category of categories) {
    if (category !== TRENDING_DIGEST_CATEGORY && existing.has(category)) continue
    if (result.groqCalls >= MAX_GROQ_CALLS) break
    const stories =
      category === TRENDING_DIGEST_CATEGORY
        ? await sql`
            SELECT title, summary FROM story_clusters
            WHERE id = ANY(${storyIds})
            ORDER BY score DESC NULLS LAST, id
            LIMIT ${DIGEST_STORY_CAP}
          `
        : await sql`
            SELECT title, summary FROM story_clusters
            WHERE id = ANY(${storyIds}) AND category = ${category}
            ORDER BY score DESC NULLS LAST, id
            LIMIT ${DIGEST_STORY_CAP}
          `
    if (stories.length === 0) continue
    const notes = stories
      .map((s) => `- ${s.title}${s.summary ? `: ${(s.summary as string).slice(0, 200)}` : ''}`)
      .join('\n')
    let digestText: string
    try {
      result.groqCalls++
      digestText = await summarizeCategoryDigest(notes, { fallbackOnLimit: false })
    } catch (error) {
      console.warn('⚠️ Groq limit reached during category digests; stopping this run.', error)
      return result
    }
    const digest = isUsableSummary(digestText) ? parseDigestForStorage(digestText) : null
    if (!digest) {
      console.warn(`⚠️ Unusable digest for ${category}; skipping rather than persisting a fragment`)
      continue
    }
    if (category === TRENDING_DIGEST_CATEGORY) {
      await sql`
        INSERT INTO category_digests (category, digest_date, digest)
        VALUES (${category}, ${digestDate}, ${serializeDigest(digest)}::jsonb)
        ON CONFLICT (category, digest_date)
        DO UPDATE SET digest = EXCLUDED.digest, generated_at = now()
      `
    } else {
      await sql`
        INSERT INTO category_digests (category, digest_date, digest)
        VALUES (${category}, ${digestDate}, ${serializeDigest(digest)}::jsonb)
        ON CONFLICT (category, digest_date) DO NOTHING
      `
    }
    result.digestsGenerated++
  }
  return result
}
