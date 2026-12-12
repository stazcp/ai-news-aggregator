import './load-env'
import type { StoryCluster } from '@/types'
import { getStoryClusters } from '@/lib/clustering/clusterService'
import { outletFromSource } from '@/lib/clustering/sourceDiversity'
import { deterministicClusters } from '@/lib/clustering/deterministicClusters'
import type { MergeLogEntry } from '@/lib/clustering/embeddingMerge'
import {
  DEFAULT_JUDGE_MAX_CALLS,
  JUDGE_MAX_CALLS_ENV,
  MergeJudge,
  type JsonBatchCall,
} from '@/lib/clustering/mergeJudge'
import { CLASSIFY_MAX_CALLS_ENV, DEFAULT_CLASSIFY_MAX_CALLS } from '@/lib/clustering/storyClassifier'
import { classifyHomepageStories } from '@/lib/evidence/storyClassification'
import { DEFAULT_TOP_DEDUPE_MAX_CALLS, TOP_DEDUPE_MAX_CALLS_ENV } from '@/lib/clustering/topDedupe'
import { dedupeHomepageTop, topDedupeSummary } from '@/lib/evidence/topDedupe'
import { loadArticleVectors } from '@/lib/evidence/articleVectors'
import { fastJsonBatchCall } from '@/lib/ai/groq'
import { readSummary, sweepExpired, writeSummary } from '@/lib/cache/pgStore'
import { envBool, envCeiling } from '@/lib/config/env'
import { persistClusters } from '@/lib/evidence/clusterPersist'
import { getSql } from '@/lib/evidence/db'
import {
  decideSummaryExit,
  generateSummaries,
  minHomepageCoverage,
  readCoverageWithRetry,
  type SummaryRunResult,
} from '@/lib/evidence/storySummaries'
import { groqAuthFailureReason, isGroqTransportFailure } from '@/lib/ai/groqErrors'
import { toClusterArticle, type ClusterArticleRow } from '@/lib/evidence/clusterInput'

// Runs the in-memory clustering engine over the evidence DB's recent articles
// and persists the snapshot as long-lived stories (stable ids via member
// overlap), then generates bounded Groq summaries + daily category digests.
// Persisted summaries come from storySummaries; skip the engine's own top-N
// summarization pass unless explicitly re-enabled.
process.env.CLUSTER_SUMMARIZE_TOP_N ??= '0'

const WINDOW_HOURS = 48
// Safety cap, not the window: 48h held 4,036-4,357 articles in Nov 2026, and
// the old cap of 2000 silently cut clustering to the newest ~25h. Measured
// offline on 4,357 articles: TF-IDF seeding ~26s (it grows roughly with
// articles x seeds), embedding merge <1s, ~300MB RSS.
const ARTICLE_LIMIT = 8000 // the 48h count peaked at 6,023 (Nov 2026); a run at the cap warns
// The opt-in LLM engine makes per-seed Groq calls; it keeps its old window.
const LLM_ARTICLE_LIMIT = 2000
// TF-IDF reads title + body; the embedding saw title + about 1,100 body
// chars (chunk 0) and the summary pass reads its own 700. A 2,000-char body
// prefix keeps the lead and the key paragraphs TF-IDF matches on without
// moving megabytes of full bodies (p90 6.7k chars) per run.
const CLUSTER_BODY_CHARS = 2000

type GroqPreflight =
  | { ok: true }
  | { ok: false; reason: 'no-key' | 'unreachable' }
  | { ok: false; reason: 'auth'; status: number }

const PREFLIGHT_ATTEMPTS = 3
const PREFLIGHT_BACKOFF_MS = [1000, 3000]

const keyIsMissing = () => !process.env.GROQ_API_KEY?.trim()

/** Groq's error code from a JSON error body, if any; the body itself is never logged. */
async function errorCodeOf(res: Response): Promise<string | undefined> {
  try {
    const body = (await res.json()) as { error?: { code?: unknown } }
    return typeof body?.error?.code === 'string' ? body.error.code : undefined
  } catch {
    return undefined
  }
}

async function preflightOnce(): Promise<GroqPreflight> {
  try {
    const res = await fetch('https://api.groq.com/openai/v1/models', {
      headers: { Authorization: `Bearer ${process.env.GROQ_API_KEY}` },
      signal: AbortSignal.timeout(5000),
    })
    if (res.ok) return { ok: true }
    // Distinguish a refused key from a blocked network: both used to read as
    // "unreachable", so an expired key silently produced no summaries forever.
    const code = await errorCodeOf(res)
    if (res.status === 401 || res.status === 403) {
      console.warn(`⚠️ Groq preflight: ${groqAuthFailureReason(res.status, code)}`)
      return { ok: false, reason: 'auth', status: res.status }
    }
    console.warn(
      `⚠️ Groq preflight failed: HTTP ${res.status}${code ? `, code ${code}` : ''}`
    )
    return { ok: false, reason: 'unreachable' }
  } catch (error) {
    console.warn('⚠️ Groq preflight failed: network error —', (error as Error).name)
    return { ok: false, reason: 'unreachable' }
  }
}

// One cheap authenticated call up front: some networks are blocked outright at
// Groq's edge (403 for every request), which the engine's per-seed error
// handling would otherwise turn into ~200 doomed calls and zero clusters.
// A transient failure is retried; a 401/403 is final.
async function groqPreflight(): Promise<GroqPreflight> {
  if (keyIsMissing()) {
    console.warn('⚠️ GROQ_API_KEY is not set — no summaries will be generated.')
    return { ok: false, reason: 'no-key' }
  }
  let outcome: GroqPreflight = { ok: false, reason: 'unreachable' }
  for (let attempt = 0; attempt < PREFLIGHT_ATTEMPTS; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, PREFLIGHT_BACKOFF_MS[attempt - 1]))
    outcome = await preflightOnce()
    if (outcome.ok || outcome.reason === 'auth') return outcome
  }
  return outcome
}

/** An error as one short line: its message, whitespace collapsed, at most 200 chars. */
function oneLine(error: unknown): string {
  const raw = (error as { message?: unknown } | null)?.message
  return (typeof raw === 'string' ? raw : String(error)).replace(/\s+/g, ' ').slice(0, 200)
}

/** One line on stderr, then a non-zero exit, so the workflow step goes red. */
function failRun(reason: string): never {
  console.error(`✖ persist-clusters failed: ${reason}`)
  process.exit(1)
}

/** One line per merge, attachment and new cluster, with member ids, so a wrong merge can be undone. */
function logMerges(log: MergeLogEntry[]) {
  for (const entry of log) {
    const ids = entry.ids.map((list) => list.join(',')).join(' + ')
    const why =
      entry.kind === 'merge'
        ? ` cos=${entry.cosine}${entry.evidence ? ` evidence=${entry.evidence.join('|')}` : ''}`
        : ''
    console.log(`${entry.kind}${why} "${entry.title.slice(0, 80)}": ${ids}`)
  }
}

async function main() {
  const started = Date.now()
  const sql = getSql()
  const rows = (await sql`
    SELECT id, title, left(body, ${CLUSTER_BODY_CHARS}) AS body, url, category, published_at,
           source, raw_json
    FROM articles
    WHERE published_at > now() - make_interval(hours => ${WINDOW_HOURS})
    ORDER BY published_at DESC, id
    LIMIT ${ARTICLE_LIMIT}
  `) as unknown as ClusterArticleRow[]
  const articles = rows.map(toClusterArticle)
  console.log(`loaded ${articles.length} articles from the last ${WINDOW_HOURS}h, clustering…`)
  if (rows.length >= ARTICLE_LIMIT) {
    console.log(
      `::warning title=persist-clusters::Article cap ${ARTICLE_LIMIT} reached; clustering covers ` +
        `less than the last ${WINDOW_HOURS}h`
    )
  }

  const preflight = await groqPreflight()
  const groqOk = preflight.ok
  // The full engine's per-seed LLM refinement is UNCAPPED (~100-200 70B calls
  // over a 2000-article window) — orders of magnitude beyond the summaries
  // budget. Deterministic clustering is the default; the LLM engine is a
  // deliberate opt-in, never an ambient cost.
  const useLlmEngine = envBool('CLUSTERS_USE_LLM', false) && groqOk
  let clusters: StoryCluster[]
  let vectors = new Map<string, Float32Array>()
  let vectorNote = ''
  // The judge and classifier call Groq only when the preflight reached it
  // with an accepted key; any failure falls back to the deterministic rules
  // and never fails the run. The first transport failure (timeout, 5xx,
  // connection) ends LLM calls for the run: the judge stops itself, and the
  // classifier is then given no call, so a hanging Groq costs one timeout.
  let llmTransportDown = false
  const llmCall: JsonBatchCall | null = !preflight.ok
    ? null
    : async (system, user, tokens) => {
        try {
          return await fastJsonBatchCall('ingestJsonBatch', system, user, tokens)
        } catch (error) {
          if (isGroqTransportFailure(error)) llmTransportDown = true
          throw error
        }
      }
  const judge = new MergeJudge({
    call: llmCall,
    cache: { get: readSummary, set: writeSummary },
    maxCalls: envCeiling(JUDGE_MAX_CALLS_ENV, DEFAULT_JUDGE_MAX_CALLS),
  })
  if (useLlmEngine) {
    const engine = await getStoryClusters(articles.slice(0, LLM_ARTICLE_LIMIT))
    // Nothing persisted is a failed run, not a green one
    if (engine.rateLimited) failRun('clustering was rate limited; nothing persisted this run')
    clusters = engine.clusters
  } else {
    if (!groqOk && preflight.reason === 'unreachable') {
      console.warn(
        '⚠️ Groq preflight unreachable after retries — deterministic clustering, no judge or classifier; ' +
          'summaries will still be attempted.'
      )
    }
    const outletById = new Map(rows.map((r) => [r.id, outletFromSource(r.source)]))
    try {
      vectors = await loadArticleVectors(
        sql,
        rows.map((r) => r.id)
      )
    } catch (error) {
      // Without vectors the run is today's TF-IDF clustering, not a failure;
      // but it must be visible on the workflow run, not only in the log.
      vectorNote = ' Embedding merge SKIPPED: article vectors could not be loaded.'
      console.log(
        `::warning title=persist-clusters::Article vectors could not be loaded; ` +
          `clustered without the embedding merge (${oneLine(error)})`
      )
    }
    const result = await deterministicClusters(articles, outletById, vectors, { judge })
    const st = result.stats
    console.log(
      `embedding merge: ${result.titled} clusters -> ${result.clusters.length} kept ` +
        `(${st.merges} merges, ${st.attached} attached, ${st.seeded} new; ` +
        `${st.candidates} candidates: ${st.auto} auto, judge ${st.judgeConfirmed} yes / ` +
        `${st.judgeRejected} no, fallback ${st.fallbackAccepted} yes / ${st.fallbackRejected} no; ` +
        `${vectors.size} of ${articles.length} articles have a vector)`
    )
    logMerges(result.log)
    clusters = result.clusters
  }
  console.log(`clustered into ${clusters.length} stories, persisting…`)

  const persisted = await persistClusters(clusters, articles, {
    vectorOf: (id) => vectors.get(id),
  })

  // Classify the homepage's unclassified stories before the summary pass, so
  // summaries follow the final page order. Never fails the run.
  let classifyNote = ''
  try {
    const c = await classifyHomepageStories(sql, {
      newStoryIds: persisted.createdIds,
      call: llmTransportDown ? null : llmCall,
      maxCalls: envCeiling(CLASSIFY_MAX_CALLS_ENV, DEFAULT_CLASSIFY_MAX_CALLS),
    })
    classifyNote = c.skippedReason
      ? ` Classify: skipped (${c.skippedReason}).`
      : ` Classify: ${c.calls} calls, ${c.classified} classified, ${c.skipped} left` +
        `${c.failures ? `, ${c.failures} failed` : ''}.`
  } catch (error) {
    classifyNote = ` Classify: failed (${oneLine(error)}).`
  }
  // Fold top cards that report the same event (one call at most), after
  // classification has settled the page order and before the summary pass,
  // so summaries cover the page readers will see. Never fails the run.
  let dedupeNote = ''
  try {
    const d = await dedupeHomepageTop(sql, {
      call: llmTransportDown ? null : llmCall,
      cache: { get: readSummary, set: writeSummary },
      maxCalls: envCeiling(TOP_DEDUPE_MAX_CALLS_ENV, DEFAULT_TOP_DEDUPE_MAX_CALLS),
    })
    dedupeNote = ` ${topDedupeSummary(d)}`
    console.log(topDedupeSummary(d))
  } catch (error) {
    dedupeNote = ` Top dedupe: failed (${oneLine(error)}).`
    console.warn(`⚠️ top dedupe failed: ${oneLine(error)}`)
  }
  const js = judge.stats
  const judgeNote =
    ` Judge: ${js.calls} calls, ${js.cached} cached, ${js.confirmed} yes / ${js.rejected} no, ` +
    `${js.unanswered} unanswered, ${js.fallback} to fallback` +
    `${js.failures ? `, ${js.failures} failed` : ''}${js.stopped ? ` (stopped: ${js.stopped})` : ''}.`
  // Summaries run unless the key is missing or was rejected (401). A preflight
  // that stayed unreachable, or a 403 (possibly a network block), still tries:
  // the coverage verdict below decides whether the run failed.
  const preflightAuthStatus =
    !preflight.ok && preflight.reason === 'auth' ? preflight.status : undefined
  const attemptSummaries = !keyIsMissing() && preflightAuthStatus !== 401
  // Any throw from here on (a DB error mid-pass, a bug) ends with the same
  // one-line failure as a verdict, never a stack dump with a green-looking tail.
  let summaries: SummaryRunResult
  try {
    summaries = attemptSummaries
      ? await generateSummaries(persisted.storyIds)
      : { summariesGenerated: 0, digestsGenerated: 0, groqCalls: 0 }
  } catch (error) {
    failRun(`summary pass threw: ${oneLine(error)}`)
  }

  const seconds = Math.round((Date.now() - started) / 1000)
  console.log(
    `done in ${seconds}s — stories: ${persisted.storiesCreated} created, ` +
      `${persisted.storiesUpdated} updated (${persisted.clustersSkipped} clusters skipped), ` +
      `${persisted.membersAdded} members added, ${persisted.storiesFolded} older stories folded ` +
      `(+${persisted.membersFolded} members); ` +
      `${summaries.summariesGenerated} summaries + ${summaries.digestsGenerated} digests ` +
      `generated (${summaries.groqCalls} Groq calls).${judgeNote}${classifyNote}${dedupeNote}${vectorNote}`
  )

  // Delete expired summary_cache rows (judge verdicts expire after 72h, and
  // the web-request sweep may never run). Bounded, and never throws.
  await sweepExpired()

  // Clusters are persisted either way (the archive keeps accumulating); only
  // then does a rejected key, a missing key in CI, or low homepage coverage
  // turn the step red.
  try {
    // Retried once; still unreadable means "coverage unknown", which the
    // verdict treats as a warning (the 401 and missing-key rules still apply).
    const coverage = await readCoverageWithRetry()
    const decision = decideSummaryExit({
      result: attemptSummaries ? summaries : undefined,
      preflightAuthStatus,
      keyMissing: keyIsMissing(),
      inCI: !!(process.env.GITHUB_ACTIONS || process.env.CI),
      coverage,
      minCoverage: minHomepageCoverage(),
    })
    console.log(decision.summaryLine)
    if (decision.warning) console.warn(`⚠️ ${decision.warning}`)
    if (decision.exitCode !== 0) failRun(decision.failure ?? 'summary run failed')
  } catch (error) {
    failRun(`summary verdict threw: ${oneLine(error)}`)
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
