import './load-env'
import { Article, StoryCluster } from '@/types'
import { getStoryClusters } from '@/lib/clustering/clusterService'
import { computeSeverity, scoreCluster } from '@/lib/clustering/severity'
import { dropSingleSourceClusters, outletFromSource } from '@/lib/clustering/sourceDiversity'
import { mergeClustersByTitle, preClusterArticles } from '@/lib/clustering/textCluster'
import { ENV_DEFAULTS, envBool, envInt, envNumber } from '@/lib/config/env'
import { persistClusters } from '@/lib/evidence/clusterPersist'
import { getSql } from '@/lib/evidence/db'
import {
  decideSummaryExit,
  generateSummaries,
  minHomepageCoverage,
  readCoverageWithRetry,
  type SummaryRunResult,
} from '@/lib/evidence/storySummaries'
import { groqAuthFailureReason } from '@/lib/ai/groqErrors'
import { toClusterArticle, type ClusterArticleRow } from '@/lib/evidence/clusterInput'

// Runs the in-memory clustering engine over the evidence DB's recent articles
// and persists the snapshot as long-lived stories (stable ids via member
// overlap), then generates bounded Groq summaries + daily category digests.
// Persisted summaries come from storySummaries; skip the engine's own top-N
// summarization pass unless explicitly re-enabled.
process.env.CLUSTER_SUMMARIZE_TOP_N ??= '0'

const WINDOW_HOURS = 48
const ARTICLE_LIMIT = 2000 // matches the feed pipeline's NEWS_GLOBAL_LIMIT scale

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

// Degraded mode when the LLM tier is unavailable: the engine's own
// deterministic stages (TF-IDF seeds + title merge + category severity/score),
// so the evidence archive keeps accumulating stories through Groq outages.
// outletById maps article id -> canonical outlet slug (articles.source).
function deterministicClusters(
  articles: Article[],
  outletById: Map<string, string | undefined>
): StoryCluster[] {
  const seeds = preClusterArticles(articles, {
    threshold: envNumber('PRECLUSTER_THRESHOLD', ENV_DEFAULTS.preclusterThreshold),
    minSize: envInt('PRECLUSTER_MIN_SIZE', ENV_DEFAULTS.preclusterMinSize),
    maxGroup: envInt('PRECLUSTER_MAX_GROUP', ENV_DEFAULTS.preclusterMaxGroup),
  })
  const diverse = dropSingleSourceClusters(seeds, (id) => outletById.get(id))
  const merged = mergeClustersByTitle(diverse, {
    threshold: envNumber('CLUSTER_TITLE_MERGE', ENV_DEFAULTS.clusterTitleMerge),
  })
  const articleById = new Map(articles.map((a) => [a.id, a]))
  return merged
    .map((cluster) => {
      const members = cluster.articleIds
        .map((id) => articleById.get(id))
        .filter(Boolean) as Article[]
      const { ambiguous: _drop, ...severity } = computeSeverity({ ...cluster, articles: members })
      const withMeta: StoryCluster = { ...cluster, articles: members, severity }
      const imageUrls = [
        ...new Set(
          members.map((a) => a.urlToImage).filter((u) => u && !u.includes('placehold.co'))
        ),
      ].slice(0, 4)
      return { ...withMeta, imageUrls, score: scoreCluster(withMeta) }
    })
    .filter((c) => (c.articles?.length || 0) >= 2)
    .sort((a, b) => (b.score || 0) - (a.score || 0))
}

async function main() {
  const started = Date.now()
  const sql = getSql()
  const rows = (await sql`
    SELECT id, title, body, url, category, published_at, source, raw_json
    FROM articles
    WHERE published_at > now() - make_interval(hours => ${WINDOW_HOURS})
    ORDER BY published_at DESC
    LIMIT ${ARTICLE_LIMIT}
  `) as unknown as ClusterArticleRow[]
  const articles = rows.map(toClusterArticle)
  console.log(`loaded ${articles.length} articles from the last ${WINDOW_HOURS}h, clustering…`)

  const preflight = await groqPreflight()
  const groqOk = preflight.ok
  // The full engine's per-seed LLM refinement is UNCAPPED (~100-200 70B calls
  // over a 2000-article window) — orders of magnitude beyond the summaries
  // budget. Deterministic clustering is the default; the LLM engine is a
  // deliberate opt-in, never an ambient cost.
  const useLlmEngine = envBool('CLUSTERS_USE_LLM', false) && groqOk
  let clusters: StoryCluster[]
  if (useLlmEngine) {
    const engine = await getStoryClusters(articles)
    if (engine.rateLimited) {
      console.warn('⚠️ Clustering was rate limited; nothing to persist this run.')
      return
    }
    clusters = engine.clusters
  } else {
    if (!groqOk && preflight.reason === 'unreachable') {
      console.warn(
        '⚠️ Groq preflight unreachable after retries — deterministic clustering; ' +
          'summaries will still be attempted.'
      )
    }
    const outletById = new Map(rows.map((r) => [r.id, outletFromSource(r.source)]))
    clusters = deterministicClusters(articles, outletById)
  }
  console.log(`clustered into ${clusters.length} stories, persisting…`)

  const persisted = await persistClusters(clusters, articles)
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
      `${persisted.membersAdded} members added; ` +
      `${summaries.summariesGenerated} summaries + ${summaries.digestsGenerated} digests ` +
      `generated (${summaries.groqCalls} Groq calls)`
  )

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
