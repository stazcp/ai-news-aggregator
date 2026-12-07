import { Article } from '@/types'
import { summarizeCategoryDigest, summarizeClusterWithShort } from '@/lib/ai/groq'
import {
  groqAuthFailureReason,
  groqErrorCode,
  groqErrorStatus,
  GroqTransportError,
  isGroqAuthError,
} from '@/lib/ai/groqErrors'
import {
  STORY_LIMIT,
  fetchHomepageCoverage,
  fetchHomepageStoryIds,
} from '@/lib/homepage/storySelection'
import { getSql } from './db'
import { stripUnstorable } from './persist'

export interface SummaryRunResult {
  summariesGenerated: number
  digestsGenerated: number
  groqCalls: number
  /** Story summary calls made this run (each one Groq call). */
  summaryCalls?: number
  /** Story summary calls that wrote nothing (error, limit, or unusable reply). */
  summaryFailures?: number
  /** Digest calls that wrote nothing. */
  digestFailures?: number
  /** HTTP status when Groq refused the credentials (401/403); the run stopped calling. */
  authStatus?: number
  /** One-line, secret-free reason the run stopped early (auth, limit, consecutive failures). */
  stopReason?: string
}

export interface SummaryCandidate {
  id: string
  score: number | null
  summary: string | null
  summaryArticleCount: number | null
  memberCount: number
  category: string | null
  /** Stored one-sentence card line; only consulted when shortColumnExists. */
  shortSummary?: string | null
  /** False until migration 005 adds short_summary: then a missing short is expected. */
  shortColumnExists?: boolean
  summaryGeneratedAt?: string | Date | null
}

/**
 * Default per-run ceiling on long-form story summaries: one per homepage story
 * (STORY_LIMIT), so a bad run can never spend more than one homepage's worth.
 */
export const DEFAULT_MAX_SUMMARIES_PER_RUN = 60
/** Env variable overriding DEFAULT_MAX_SUMMARIES_PER_RUN. */
export const MAX_SUMMARIES_ENV = 'SUMMARY_MAX_PER_RUN'

/**
 * The per-run summary ceiling: SUMMARY_MAX_PER_RUN when it is a plain
 * non-negative integer (/^\d+$/), clamped to STORY_LIMIT; otherwise 60.
 */
export function maxSummariesPerRun(): number {
  const raw = process.env[MAX_SUMMARIES_ENV]?.trim()
  if (!raw) return DEFAULT_MAX_SUMMARIES_PER_RUN
  if (!/^\d+$/.test(raw)) {
    console.warn(
      `⚠️ ${MAX_SUMMARIES_ENV}="${raw}" is not a non-negative integer; ` +
        `using ${DEFAULT_MAX_SUMMARIES_PER_RUN}`
    )
    return DEFAULT_MAX_SUMMARIES_PER_RUN
  }
  return Math.min(Number.parseInt(raw, 10), STORY_LIMIT)
}

/** Default minimum share of homepage stories with a stored summary after a run. */
export const DEFAULT_MIN_HOMEPAGE_COVERAGE = 0.8
/**
 * Env variable overriding DEFAULT_MIN_HOMEPAGE_COVERAGE: a fraction in [0,1]
 * or a percent in (1,100] ("80" means 0.8). Unset or empty means the default.
 */
export const MIN_COVERAGE_ENV = 'SUMMARY_MIN_COVERAGE'

export function minHomepageCoverage(): number {
  const raw = process.env[MIN_COVERAGE_ENV]?.trim()
  if (!raw) return DEFAULT_MIN_HOMEPAGE_COVERAGE
  const value = /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : NaN
  let fraction: number
  if (value >= 0 && value <= 1) fraction = value
  else if (value > 1 && value <= 100) fraction = value / 100
  else {
    console.warn(
      `⚠️ ${MIN_COVERAGE_ENV}="${raw}" is not a fraction in [0,1] or a percent in (1,100]; ` +
        `using ${DEFAULT_MIN_HOMEPAGE_COVERAGE}`
    )
    return DEFAULT_MIN_HOMEPAGE_COVERAGE
  }
  if (fraction === 0) {
    console.warn(`⚠️ ${MIN_COVERAGE_ENV}=0 — the homepage coverage check is disabled`)
  }
  return fraction
}

/**
 * Stop calling after this many requests in a row fail in transport (timeout,
 * connection error, 5xx): a brown-out. Unusable HTTP-200 replies do not count.
 */
export const MAX_CONSECUTIVE_FAILURES = 3

/** At most this many category digests per run. */
const MAX_DIGESTS_PER_RUN = 6
/** Regenerate a summary once the story has grown by this factor since it was written. */
export const GROWTH_FACTOR = 1.5
/**
 * A summary stored without its short card line is retried at most this often:
 * the model occasionally omits it, and retrying every run would spend a call
 * per run on the same story for nothing.
 */
const SHORT_RETRY_HOURS = 24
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

/**
 * Whether a story's stored summary is stale: none stored, the member set has
 * grown to GROWTH_FACTOR (1.5x) the count it was written at, or the short card
 * line is missing (retried at most every SHORT_RETRY_HOURS).
 */
export function needsSummary(c: SummaryCandidate, now = Date.now()): boolean {
  if (c.summary === null) return true
  if (c.memberCount >= GROWTH_FACTOR * (c.summaryArticleCount ?? 0)) return true
  if (c.shortColumnExists && !c.shortSummary?.trim()) {
    const generatedAt = c.summaryGeneratedAt ? new Date(c.summaryGeneratedAt).getTime() : NaN
    return isNaN(generatedAt) || now - generatedAt >= SHORT_RETRY_HOURS * 3_600_000
  }
  return false
}

/**
 * Stories that need a (re)generated summary (see needsSummary): every story
 * with no summary first, then the stale ones (grown, or missing the short
 * line), each group in input order. Callers pass homepage rank order, so a run
 * cut short by the ceiling spends its calls on uncovered stories, top first.
 */
export function selectStoriesForSummary(
  candidates: SummaryCandidate[],
  limit = maxSummariesPerRun(),
  now = Date.now()
): string[] {
  const due = candidates.filter((c) => needsSummary(c, now))
  return [...due.filter((c) => c.summary === null), ...due.filter((c) => c.summary !== null)]
    .slice(0, Math.max(0, limit))
    .map((c) => c.id)
}

export interface SummaryExitInput {
  /** The run's result; undefined when summaries were not attempted. */
  result?: SummaryRunResult
  /** Groq status from the preflight when it refused the key (401/403). */
  preflightAuthStatus?: number
  keyMissing: boolean
  /** Running in CI (GITHUB_ACTIONS or CI set). */
  inCI: boolean
  /** Homepage stories with a stored summary, measured after the run; null when it could not be read. */
  coverage: { total: number; summarized: number } | null
  minCoverage: number
}

export interface SummaryExitDecision {
  exitCode: 0 | 1
  /** Always one line: calls made, written, failed, coverage. */
  summaryLine: string
  /** Set when exitCode is 1: the one-line reason. */
  failure?: string
  /** Set for a green run with failures: one warn line. */
  warning?: string
}

/**
 * Whether the ingest step goes red. Judged by homepage coverage, not by how
 * many calls failed: exit 1 when Groq rejects the key (401), when the key is
 * missing in CI, or when fewer than minCoverage of the homepage's stories
 * have a summary. A 403 can be a network block, so it fails only through the
 * coverage rule. Missing key outside CI stays a warning.
 */
/** Whole percent, rounded down (cleaned of float noise: 0.57 is 57, not 56). */
function floorPercent(fraction: number): number {
  return Math.floor(Math.round(fraction * 1e6) / 1e4)
}

/** Whole percent, rounded up: with floorPercent for the measured value, a miss never prints as "80% is below 80%". */
function ceilPercent(fraction: number): number {
  return Math.ceil(Math.round(fraction * 1e6) / 1e4)
}

export function decideSummaryExit(input: SummaryExitInput): SummaryExitDecision {
  const r = input.result
  const calls = r?.summaryCalls ?? 0
  const written = r?.summariesGenerated ?? 0
  const failed = (r?.summaryFailures ?? 0) + (r?.digestFailures ?? 0)
  const coverage = input.coverage
  const ratio = !coverage ? null : coverage.total === 0 ? 1 : coverage.summarized / coverage.total
  const pct = ratio === null ? 'unknown' : `${floorPercent(ratio)}%`
  const summaryLine =
    `summaries: ${calls} calls, ${written} written, ${failed} failed ` +
    `(${r?.digestsGenerated ?? 0} digests); homepage coverage ` +
    (coverage ? `${coverage.summarized}/${coverage.total} (${pct})` : 'unknown')
  const minPct = `${ceilPercent(input.minCoverage)}%`
  const why = r?.stopReason ? `; ${r.stopReason}` : ''

  // A 401 from either source fails: a preflight 403 must not mask a run's 401.
  if (input.preflightAuthStatus === 401 || r?.authStatus === 401) {
    return {
      exitCode: 1,
      summaryLine,
      failure: `${groqAuthFailureReason(401)}; rotate the GROQ_API_KEY secret`,
    }
  }
  if (input.keyMissing) {
    if (input.inCI) {
      return { exitCode: 1, summaryLine, failure: 'GROQ_API_KEY is not set in CI' }
    }
    return { exitCode: 0, summaryLine, warning: 'GROQ_API_KEY is not set; no summaries generated' }
  }
  if (ratio === null) {
    return {
      exitCode: 0,
      summaryLine,
      warning: `coverage unknown (the homepage selection could not be read); ${failed} calls failed${why}`,
    }
  }
  if (ratio < input.minCoverage) {
    return {
      exitCode: 1,
      summaryLine,
      failure: `homepage summary coverage ${pct} is below ${minPct}${why}`,
    }
  }
  if (failed > 0 || r?.stopReason) {
    return {
      exitCode: 0,
      summaryLine,
      warning: `${failed} summary/digest calls failed, coverage ${pct} (min ${minPct})${why}`,
    }
  }
  return { exitCode: 0, summaryLine }
}

/** Homepage coverage after the run, for decideSummaryExit. */
export async function measureHomepageCoverage(): Promise<{ total: number; summarized: number }> {
  return fetchHomepageCoverage(getSql())
}

/**
 * Coverage, read up to `attempts` times; null when every read throws, so the
 * verdict reports "coverage unknown" instead of failing the run on it.
 */
export async function readCoverageWithRetry(
  read: () => Promise<{ total: number; summarized: number }> = measureHomepageCoverage,
  attempts = 2,
  delayMs = 2000
): Promise<{ total: number; summarized: number } | null> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, delayMs))
    try {
      return await read()
    } catch (error) {
      console.warn(
        `⚠️ coverage read failed (attempt ${attempt + 1}/${attempts}):`,
        String((error as Error)?.message ?? error).slice(0, 200)
      )
    }
  }
  return null
}

/** Secret-free reason for an error that stopped the run: status and code only. */
function stopReasonFor(error: unknown, stage: string): string {
  const status = groqErrorStatus(error)
  const code = groqErrorCode(error)
  if (status === 401 || status === 403) return groqAuthFailureReason(status, code)
  return `Groq limit reached during ${stage} (HTTP ${status ?? 'n/a'}${code ? `, code ${code}` : ''})`
}

/**
 * Top categories among the given stories: most stories first, then best
 * score (callers pass homepage rank position), then name — deterministic for a given snapshot.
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
 * Generates long-form summaries for every story the homepage will show whose
 * stored summary is missing or stale (needsSummary), in homepage rank order,
 * plus one digest per top category of the homepage's stories per UTC day.
 * Bounded Groq usage: at most maxSummariesPerRun() summaries plus
 * 1 + MAX_DIGESTS_PER_RUN digests. Skips gracefully when GROQ_API_KEY is
 * absent; stops calling (without throwing, `stopReason` set) on a rate/spend
 * limit, a 401/403 (`authStatus` set), or MAX_CONSECUTIVE_FAILURES in a row.
 */
export async function generateSummaries(storyIds: string[]): Promise<SummaryRunResult> {
  const result: SummaryRunResult = {
    summariesGenerated: 0,
    digestsGenerated: 0,
    groqCalls: 0,
    summaryCalls: 0,
    summaryFailures: 0,
    digestFailures: 0,
  }
  if (!process.env.GROQ_API_KEY) {
    console.warn('⚠️ GROQ_API_KEY is not set — skipping story summaries and category digests')
    return result
  }
  const sql = getSql()
  const maxSummaries = maxSummariesPerRun()
  if (maxSummaries === 0) {
    console.warn(`⚠️ ${MAX_SUMMARIES_ENV}=0 — story summaries are disabled for this run`)
  }
  const maxGroqCalls = maxSummaries + 1 + MAX_DIGESTS_PER_RUN

  // The homepage's stories, not just the ones this run touched: a story can
  // stay on the homepage for 48h after its last update.
  const homepageIds = await fetchHomepageStoryIds(sql)
  const allIds = [...new Set([...homepageIds, ...storyIds])]
  if (allIds.length === 0) return result

  const rows = await sql`
    SELECT sc.id, sc.score, sc.summary, sc.summary_article_count, sc.summary_generated_at,
           sc.category,
           -- via to_jsonb: NULL / false (not an error) before migration 005.
           to_jsonb(sc) ->> 'short_summary' AS short_summary,
           to_jsonb(sc) ? 'short_summary' AS has_short_column,
           (SELECT count(*)::int FROM cluster_articles ca WHERE ca.cluster_id = sc.id)
             AS member_count
    FROM story_clusters sc
    WHERE sc.id = ANY(${allIds})
  `
  const candidateById = new Map<string, SummaryCandidate>(
    rows.map((r) => [
      r.id as string,
      {
        id: r.id as string,
        score: r.score as number | null,
        summary: r.summary as string | null,
        summaryArticleCount: r.summary_article_count as number | null,
        memberCount: r.member_count as number,
        category: r.category as string | null,
        shortSummary: (r.short_summary as string | null) ?? null,
        shortColumnExists: r.has_short_column === true,
        summaryGeneratedAt: (r.summary_generated_at as string | Date | null) ?? null,
      },
    ])
  )
  const pick = (ids: string[]) =>
    ids.map((id) => candidateById.get(id)).filter((c): c is SummaryCandidate => !!c)
  // Homepage rank order: the ceiling then cuts from the bottom of the page.
  const homepageCandidates = pick(homepageIds)
  const toSummarize = selectStoriesForSummary(homepageCandidates, maxSummaries)
  if (homepageCandidates.length > 0) {
    console.log(
      `summaries: ${toSummarize.length} of ${homepageCandidates.length} homepage stories ` +
        `need one (ceiling ${maxSummaries})`
    )
  }

  // ---- Long-form story summaries ----
  // Counts transport failures only (GroqTransportError). Any reply, usable or
  // not, proves Groq is answering, so it resets the count instead.
  let consecutiveFailures = 0
  let breakerTripped = false
  for (const storyId of toSummarize) {
    if (result.groqCalls >= maxGroqCalls) break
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
      result.summaryCalls!++
      // One call yields both the long paragraph and the one-sentence card
      // line. It throws on rate/spend limits and on a 401/403 (never returns
      // headline filler), and the catch below stops the run.
      pair = await summarizeClusterWithShort(members.map(toSummaryArticle), {
        articles: SUMMARY_ARTICLE_CAP,
        chars: SUMMARY_BODY_CHARS,
      })
    } catch (error) {
      result.summaryFailures!++
      if (error instanceof GroqTransportError) {
        consecutiveFailures++
        if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
          breakerTripped = true
          result.stopReason =
            `stopped after ${MAX_CONSECUTIVE_FAILURES} consecutive Groq request failures ` +
            `(last: HTTP ${error.status ?? 'n/a'}${error.code ? `, code ${error.code}` : ''})`
          console.warn(`⚠️ ${result.stopReason}`)
          break
        }
        continue
      }
      if (isGroqAuthError(error)) result.authStatus = groqErrorStatus(error)
      result.stopReason = stopReasonFor(error, 'story summaries')
      console.warn(`⚠️ ${result.stopReason}; stopping this run.`)
      return result
    }
    consecutiveFailures = 0
    if (!pair || !isUsableSummary(pair.long)) {
      result.summaryFailures!++
      // Record the attempt on a story that already has a summary, so a
      // missing short line is retried once per SHORT_RETRY_HOURS, not every
      // run. A story with no summary keeps being retried (coverage).
      await sql`
        UPDATE story_clusters SET summary_generated_at = now()
        WHERE id = ${storyId} AND summary IS NOT NULL
      `
      continue
    }
    const summary = stripUnstorable(pair.long)
    const shortSummary = pair.short ? stripUnstorable(pair.short) || null : null
    const articleCount = candidateById.get(storyId)?.memberCount ?? members.length
    try {
      // COALESCE: a reply without a usable short line never erases the
      // stored one.
      await sql`
        UPDATE story_clusters SET
          summary = ${summary},
          short_summary = COALESCE(${shortSummary}, short_summary),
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
  // A brown-out that tripped the story breaker would fail the digests too.
  if (breakerTripped) return result
  const digestDate = new Date().toISOString().slice(0, 10) // UTC date, matches the PK
  // Digests describe what the homepage shows: its stories in homepage rank
  // order (never hidden repeats, never the frozen stored score). The rank
  // position stands in for the score in selectDigestCategories.
  const rankedForDigest = homepageCandidates.map((c, i) => ({
    id: c.id,
    category: c.category,
    score: homepageCandidates.length - i,
  }))
  const categories = [TRENDING_DIGEST_CATEGORY, ...selectDigestCategories(rankedForDigest)]
  const existingRows = await sql`
    SELECT category FROM category_digests
    WHERE digest_date = ${digestDate} AND category = ANY(${categories})
  `
  const existing = new Set(existingRows.map((r) => r.category as string))
  let digestTransportFailures = 0
  for (const category of categories) {
    if (category !== TRENDING_DIGEST_CATEGORY && existing.has(category)) continue
    if (result.groqCalls >= maxGroqCalls) break
    const digestIds = rankedForDigest
      .filter((c) => category === TRENDING_DIGEST_CATEGORY || c.category === category)
      .slice(0, DIGEST_STORY_CAP)
      .map((c) => c.id)
    if (digestIds.length === 0) continue
    // Read after the summary pass above, so fresh summaries are included
    const fetched = await sql`
      SELECT id, title, summary FROM story_clusters WHERE id = ANY(${digestIds})
    `
    const byId = new Map(fetched.map((r) => [r.id as string, r]))
    const stories = digestIds.map((id) => byId.get(id)).filter((r) => !!r) as typeof fetched
    if (stories.length === 0) continue
    const notes = stories
      .map((s) => `- ${s.title}${s.summary ? `: ${(s.summary as string).slice(0, 200)}` : ''}`)
      .join('\n')
    let digestText: string
    try {
      result.groqCalls++
      digestText = await summarizeCategoryDigest(notes, { fallbackOnLimit: false, batch: true })
    } catch (error) {
      result.digestFailures!++
      if (error instanceof GroqTransportError) {
        digestTransportFailures++
        if (digestTransportFailures >= MAX_CONSECUTIVE_FAILURES) {
          result.stopReason =
            `stopped digests after ${MAX_CONSECUTIVE_FAILURES} consecutive Groq request failures`
          console.warn(`⚠️ ${result.stopReason}`)
          return result
        }
        continue
      }
      if (isGroqAuthError(error)) result.authStatus = groqErrorStatus(error)
      result.stopReason = stopReasonFor(error, 'category digests')
      console.warn(`⚠️ ${result.stopReason}; stopping this run.`)
      return result
    }
    digestTransportFailures = 0
    const digest = isUsableSummary(digestText) ? parseDigestForStorage(digestText) : null
    if (!digest) {
      result.digestFailures!++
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
