import Groq from 'groq-sdk'
import { getCachedData, setCachedData } from '@/lib/cache'
import { shouldPersistSummaryToCache } from '@/lib/ai/summaryCache'
import { Article, StoryCluster } from '@/types'
import { ENV_DEFAULTS, envBool, envInt, envString } from '@/lib/config/env'
import { clipAtWord } from '@/lib/utils'
import { sliceWholeCodePoints } from '@/lib/utils/codePoints'
import {
  GroqTransportError,
  describeGroqError,
  isGroqAuthError,
  isGroqRateLimitError,
  isGroqTransportFailure,
} from '@/lib/ai/groqErrors'

// Lazy: groq-sdk throws at construction when the key is missing, which would
// crash consumers at import time before their own no-key guards can run.
let _groq: Groq | null = null
/**
 * Per-request options for the ingest batch job. A brown-out must not stretch a
 * call past 20 s or have the SDK retry it more than once: the summary loop
 * stops after a few consecutive failures, inside the job's 45-minute limit.
 */
export const BATCH_REQUEST_OPTIONS = { timeout: 20_000, maxRetries: 1 } as const

function getGroq(): Groq {
  if (!_groq) _groq = new Groq({ apiKey: process.env.GROQ_API_KEY })
  return _groq
}

// Groq shut down llama-3.3-70b-versatile and llama-3.1-8b-instant for free and
// developer-tier traffic on 2026-08-16; calls 404 with model_not_found. These
// are Groq's own recommended successors. Named so the next retirement is a
// two-line change rather than eight, and overridable without a deploy.
// Trimmed because a model id is matched exactly: a trailing space pasted into
// a dashboard env field would 404 every call, i.e. this bug all over again.
const MODEL_QUALITY = envString('GROQ_MODEL_QUALITY', ENV_DEFAULTS.groqModelQuality).trim()
const MODEL_FAST = envString('GROQ_MODEL_FAST', ENV_DEFAULTS.groqModelFast).trim()

// The gpt-oss models are reasoning models: they spend completion tokens on
// hidden reasoning before emitting any content, and that spend comes out of the
// same budget as the answer. A cap sized for a llama-era one-paragraph reply
// gets consumed entirely by reasoning, and the call returns an EMPTY string
// rather than an error — silently, with no exception to catch. So these caps
// are floors for "reasoning + answer", not answer length; the prompt controls
// length, and an unused cap costs nothing.
// Floored at 0: envInt accepts negatives, and a negative headroom would make
// every max_completion_tokens negative and 400 every call in the app.
const REASONING_HEADROOM = Math.max(
  0,
  envInt('GROQ_REASONING_HEADROOM', ENV_DEFAULTS.groqReasoningHeadroom)
)

// The summary sites only need light reasoning; the gpt-oss default ("medium")
// spends most of each call's latency on hidden reasoning. groq-sdk 0.23 does
// not type `reasoning_effort`, but create() forwards the body verbatim, so it
// is spread in. Other model families reject the field, so it is gated.
function summaryReasoningParams(model: string): Record<string, string> {
  return /^openai\/gpt-oss/.test(model) ? { reasoning_effort: 'low' } : {}
}

// Prompt input caps for live cluster summaries: a 40-article story otherwise
// sent every member's full text on every call. The batch job passes its own,
// larger caps.
export const CLUSTER_PROMPT_ARTICLE_CAP = 8
export const CLUSTER_PROMPT_CHARS = 400

export interface ClusterPromptCaps {
  articles: number
  chars: number
}

const LIVE_PROMPT_CAPS: ClusterPromptCaps = {
  articles: CLUSTER_PROMPT_ARTICLE_CAP,
  chars: CLUSTER_PROMPT_CHARS,
}

function clip(text: string | undefined, max: number): string {
  const t = (text || '').replace(/\s+/g, ' ').trim()
  return t.length > max ? `${sliceWholeCodePoints(t, 0, max)}…` : t
}

/** The capped "sources" block shared by every cluster summary prompt. */
export function buildClusterPromptSources(
  articles: Article[],
  caps: ClusterPromptCaps = LIVE_PROMPT_CAPS
): string {
  return articles
    .slice(0, caps.articles)
    .map(
      (a) =>
        `Source: ${a.source.name}\nTitle: ${a.title}\nSummary: ${clip(a.description, caps.chars)}\nContent: ${clip(a.content, caps.chars)}\nPublished: ${a.publishedAt}\nURL: ${a.url}\n\n`
    )
    .join('--- \n')
}

// ---- Groq concurrency + retry wrapper ----
let GROQ_IN_FLIGHT = 0
const GROQ_QUEUE: Array<() => void> = []
const GROQ_MAX = envInt('GROQ_MAX_CONCURRENCY', ENV_DEFAULTS.groqMaxConcurrency)
const GROQ_RETRY_MAX = envInt('GROQ_RETRY_MAX', ENV_DEFAULTS.groqRetryMax)
const GROQ_RETRY_BASE_MS = envInt('GROQ_RETRY_BASE_MS', ENV_DEFAULTS.groqRetryBaseMs)

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms))
}

async function acquireGroqSlot() {
  if (GROQ_IN_FLIGHT < GROQ_MAX) {
    GROQ_IN_FLIGHT++
    return
  }
  await new Promise<void>((resolve) => GROQ_QUEUE.push(resolve))
  GROQ_IN_FLIGHT++
}

function releaseGroqSlot() {
  GROQ_IN_FLIGHT = Math.max(0, GROQ_IN_FLIGHT - 1)
  const next = GROQ_QUEUE.shift()
  if (next) next()
}

/**
 * retryRateLimits: false on the batch path. Its SDK client already retries
 * once (BATCH_REQUEST_OPTIONS), and a 429 must end the summary loop at once,
 * so a second retry layer here would multiply requests for nothing.
 */
async function groqCall<T>(
  opName: string,
  call: () => Promise<T>,
  opts: { retryRateLimits?: boolean } = {}
): Promise<T> {
  const retryRateLimits = opts.retryRateLimits ?? true
  await acquireGroqSlot()
  try {
    let attempt = 0
    let delay = GROQ_RETRY_BASE_MS
    for (;;) {
      try {
        const res = await call()
        return res
      } catch (err: any) {
        const is429 = isGroqRateLimitError(err)
        console.warn(`⚠️ Groq error in ${opName}:`, describeGroqError(err))
        if (is429 && retryRateLimits && attempt < GROQ_RETRY_MAX) {
          const jitter = Math.floor(Math.random() * 200)
          await sleep(delay + jitter)
          attempt++
          delay *= 2
          continue
        }
        throw err
      }
    }
  } finally {
    releaseGroqSlot()
  }
}

/**
 * Distinguishes "the token budget ran out" from "the model returned nothing".
 * Both surface as empty or truncated content, and without finish_reason an
 * operator cannot tell which — the ambiguity that let the decommissioned-model
 * failure hide behind a generic empty result. Call it wherever content is read.
 */
function noteIfTruncated(opName: string, completion: any, effectiveHeadroom?: number): void {
  if (completion?.choices?.[0]?.finish_reason === 'length') {
    // Report the headroom this site actually used, not the base setting: the
    // severity batch scales it, so naming the base would send an operator to
    // raise a number that was not the one exhausted.
    const used = effectiveHeadroom ?? REASONING_HEADROOM
    const scaled = used === REASONING_HEADROOM ? '' : ` (${REASONING_HEADROOM} x batch scaling)`
    console.warn(
      `⚠️ ${opName}: hit the completion cap (finish_reason=length). ` +
        `Effective reasoning headroom was ${used}${scaled}; raise GROQ_REASONING_HEADROOM — ` +
        `reasoning models spend this budget before emitting any answer.`
    )
  }
}

// Rate/spend limit detection lives in groqErrors (shared with the batch job).
const isRateLimitError = isGroqRateLimitError

/** The cheaper configured model (GROQ_MODEL_FAST), used by the ingest's judge and classifier. */
export function fastModelName(): string {
  return MODEL_FAST
}

/**
 * One bounded JSON request to the fast model for the ingest batch job (merge
 * judge, story classifier): BATCH_REQUEST_OPTIONS (20 s, one SDK retry), no
 * 429 retry loop, light reasoning. Returns the reply text, or null when the
 * model returned nothing. Every failure throws; callers classify it with
 * groqErrors and fall back, the run never fails on it.
 */
export async function fastJsonBatchCall(
  opName: string,
  system: string,
  user: string,
  answerTokens: number
): Promise<string | null> {
  const completion = await groqCall(
    opName,
    () =>
      getGroq().chat.completions.create(
        {
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
          model: MODEL_FAST,
          temperature: 0,
          response_format: { type: 'json_object' },
          max_completion_tokens: answerTokens + REASONING_HEADROOM,
          ...summaryReasoningParams(MODEL_FAST),
        },
        BATCH_REQUEST_OPTIONS
      ),
    { retryRateLimits: false }
  )
  noteIfTruncated(opName, completion)
  return completion.choices[0]?.message?.content?.trim() || null
}

export async function summarizeCluster(
  articles: Article[],
  length: 'short' | 'long' = 'long',
  opts?: { fallbackOnLimit?: boolean; skipCache?: boolean }
): Promise<string> {
  // Callers persisting summaries durably pass fallbackOnLimit: false so a
  // rate/spend limit throws instead of returning joined-headline filler.
  const ALLOW_FALLBACK =
    opts?.fallbackOnLimit ??
    envBool('SUMMARY_FALLBACK_ON_LIMIT', ENV_DEFAULTS.summaryFallbackOnLimit)
  // skipCache: neither read nor write the article-id keyed cache below.
  const useCache = !opts?.skipCache
  const isShort = length === 'short'
  // v2: entries written before live summaries were limited to server content
  // are never read.
  const baseKey = `cluster-summary-v2-${articles
    .map((a) => a.id)
    .sort()
    .join('-')}`
  const cacheKey = isShort ? `${baseKey}:short` : baseKey
  const cachedSummary = useCache ? await getCachedData(cacheKey) : null
  if (cachedSummary) {
    console.log('📦 Returning cached cluster summary')
    return cachedSummary
  }

  const contentToSummarize = buildClusterPromptSources(articles)

  const prompt = `
  You are a senior news editor. Synthesize a ${isShort ? 'single-sentence' : 'single, cohesive'} summary from multiple articles covering the same event.
Requirements:
${
  isShort
    ? '- Exactly one sentence (≈18–30 words), neutral and precise.'
    : '- One paragraph, 4–6 sentences, neutral and precise.'
}
- Integrate key facts that multiple sources agree on; avoid duplication.
- Note any major disagreements or uncertainty if present.
- Prefer numbers, timeframes, concrete details; avoid rhetoric.
- Do not list sources; write a unified narrative.
Here are the sources (title, brief, content, date, url):
${contentToSummarize}
  `

  try {
    const completion = await groqCall('summarizeCluster', () =>
      getGroq().chat.completions.create({
        messages: [
          { role: 'system', content: 'You are a senior news editor.' },
          { role: 'user', content: prompt },
        ],
        model: MODEL_QUALITY,
        temperature: isShort ? 0.3 : 0.4,
        max_completion_tokens: (isShort ? 90 : 320) + REASONING_HEADROOM,
        ...summaryReasoningParams(MODEL_QUALITY),
      })
    )

    noteIfTruncated('summarizeCluster', completion)
    let summary =
      completion.choices[0]?.message?.content?.trim() || 'Summary could not be generated.'
    if (isShort) {
      // Ensure single concise sentence when short is requested
      const normalized = summary.replace(/\s+/g, ' ').trim()
      const match = normalized.match(/(.+?[.!?])(\s|$)/)
      if (match) {
        summary = match[1]
      } else {
        // Fallback: hard cut at ~140 chars
        summary = normalized.slice(0, 140)
        const lastDot = summary.lastIndexOf('.')
        if (lastDot > 40) summary = summary.slice(0, lastDot + 1)
      }
    }
    // The sentinel above is a failure marker, not a summary. Caching it pinned
    // "Summary could not be generated." in front of readers for an hour and
    // suppressed the retry that would have fixed it. shouldPersistSummaryToCache
    // already lists this exact string; it just was not consulted here.
    if (useCache && shouldPersistSummaryToCache(summary)) {
      await setCachedData(cacheKey, summary, 3600) // Cache for 1 hour
    }
    return summary
  } catch (error) {
    if (isRateLimitError(error)) {
      console.warn('⚠️ Rate/Spend limit during cluster summarization')
      if (!ALLOW_FALLBACK) throw error
      // Fallback: basic synthesized line from titles
      const titles = articles.map((a) => a.title).filter(Boolean)
      const head = titles.slice(0, 3).join(' • ')
      return head || ''
    }
    console.error('Error summarizing cluster:', describeGroqError(error))
    return 'An error occurred while generating the cluster summary.'
  }
}

/** Stored card line bounds: a 30-word sentence fits; under 6 words is a stub. */
const SHORT_SUMMARY_MAX_CHARS = 240
const SHORT_SUMMARY_MIN_WORDS = 6

export interface ClusterSummaryPair {
  long: string
  /** One sentence; null when the model omitted it. */
  short: string | null
}

/**
 * Parses the {"long","short"} JSON reply of summarizeClusterWithShort. Null
 * when the long form is missing: a truncated reply must not be persisted.
 */
export function parseClusterSummaryPair(text: string | undefined): ClusterSummaryPair | null {
  if (!text) return null
  try {
    const parsed = JSON.parse(text) as { long?: unknown; short?: unknown }
    const long = typeof parsed?.long === 'string' ? parsed.long.replace(/\s+/g, ' ').trim() : ''
    if (!long) return null
    // The prompt already asks for one sentence: re-splitting at the first ". "
    // cut "The U.S. Senate passed..." to "The U.S.". Only normalise and bound
    // it; a stub is dropped (NULL) so the card's fallback text applies instead.
    const short = clipAtWord(
      typeof parsed.short === 'string' ? parsed.short.replace(/\s+/g, ' ').trim() : '',
      SHORT_SUMMARY_MAX_CHARS
    )
    return { long, short: short.split(' ').length >= SHORT_SUMMARY_MIN_WORDS ? short : null }
  } catch {
    return null
  }
}

/**
 * Batch-job variant of summarizeCluster: one call returns both the long
 * paragraph and the one-sentence card line, so storing the short form costs
 * no extra Groq call. Uncached (callers persist durably). Throws on rate/spend
 * limits and on a rejected key (401/403), GroqTransportError when the request
 * itself failed; returns null only when Groq answered with an unusable reply.
 */
export async function summarizeClusterWithShort(
  articles: Article[],
  caps: ClusterPromptCaps = LIVE_PROMPT_CAPS
): Promise<ClusterSummaryPair | null> {
  const prompt = `
  You are a senior news editor. Synthesize summaries from multiple articles covering the same event.
Return ONLY valid JSON with this shape:
{"long": string, "short": string}
Requirements:
- long: one paragraph, 4–6 sentences, neutral and precise.
- short: exactly one sentence (≈18–30 words), neutral and precise.
- Integrate key facts that multiple sources agree on; avoid duplication.
- Note any major disagreements or uncertainty if present.
- Prefer numbers, timeframes, concrete details; avoid rhetoric.
- Do not list sources; write a unified narrative.
Here are the sources (title, brief, content, date, url):
${buildClusterPromptSources(articles, caps)}
  `

  try {
    const completion = await groqCall('summarizeClusterWithShort', () =>
      getGroq().chat.completions.create({
        messages: [
          {
            role: 'system',
            content: 'You are a senior news editor. Return valid JSON only.',
          },
          { role: 'user', content: prompt },
        ],
        model: MODEL_QUALITY,
        temperature: 0.4,
        response_format: { type: 'json_object' },
        max_completion_tokens: 420 + REASONING_HEADROOM,
        ...summaryReasoningParams(MODEL_QUALITY),
      }, BATCH_REQUEST_OPTIONS),
      { retryRateLimits: false }
    )
    noteIfTruncated('summarizeClusterWithShort', completion)
    return parseClusterSummaryPair(completion.choices[0]?.message?.content?.trim())
  } catch (error) {
    // A rejected key fails every later call too: surface it so the batch job
    // stops and fails loudly instead of counting it as one unusable reply.
    if (isRateLimitError(error) || isGroqAuthError(error)) throw error
    console.error('Error summarizing cluster (long + short):', describeGroqError(error))
    // The request failing (no status, 408, 5xx) feeds the batch breaker; any
    // other 4xx (e.g. 400 json_validate_failed) is Groq answering with an
    // unusable reply.
    if (isGroqTransportFailure(error)) throw new GroqTransportError(error)
    return null
  }
}

export async function summarizeCategoryDigest(
  content: string,
  /** batch: the ingest job's call, bounded by BATCH_REQUEST_OPTIONS; request failures throw GroqTransportError. */
  opts?: { fallbackOnLimit?: boolean; batch?: boolean }
): Promise<string> {
  const ALLOW_FALLBACK =
    opts?.fallbackOnLimit ??
    envBool('SUMMARY_FALLBACK_ON_LIMIT', ENV_DEFAULTS.summaryFallbackOnLimit)

  const prompt = `You are writing a compact "what matters today" digest for someone who can already see the cluster titles below it.
Your job is not to recap each cluster. Your job is to answer: what 2-3 forces define the day, and why do they matter?

Return ONLY valid JSON with this shape:
{"lede": string, "takeaways": string[]}

Rules:
- Lede: one sentence, 14-22 words.
- Takeaways: 2-3 items, each one sentence, 10-18 words.
- Focus on the biggest themes across the top clusters and why the day matters.
- Add value through synthesis, prioritization, momentum, implications, or what changed.
- Do NOT restate every cluster title or rewrite the visible headlines.
- Do NOT mention more than three story threads total.
- Skip low-signal side stories if they do not shape the day.
- No source callouts, no markdown, no bullets inside strings, no filler.

Cluster notes:
${content}`

  try {
    const completion = await groqCall('summarizeCategory', () =>
      getGroq().chat.completions.create({
        messages: [
          {
            role: 'system',
            content:
              'You are a concise senior news editor. Return valid JSON only. Optimize for synthesis, selectivity, and signal over repetition.',
          },
          { role: 'user', content: prompt },
        ],
        model: MODEL_QUALITY,
        temperature: 0.2,
        response_format: { type: 'json_object' },
        max_completion_tokens: 170 + REASONING_HEADROOM,
        ...summaryReasoningParams(MODEL_QUALITY),
      }, opts?.batch ? BATCH_REQUEST_OPTIONS : undefined),
      { retryRateLimits: !opts?.batch }
    )

    // Most truncation-prone of the live sites: it must close a JSON object, so
    // a cut-off answer is unparseable rather than merely short.
    noteIfTruncated('summarizeCategoryDigest', completion)
    const content = completion.choices[0]?.message?.content?.trim()
    return content || 'Summary not available'
  } catch (error) {
    // A revoked key fails every later call: rethrow so the batch stops (the
    // live route maps a throw to the same 502 as the sentinel string).
    if (isGroqAuthError(error)) throw error
    if (isRateLimitError(error)) {
      console.warn('⚠️ Rate/Spend limit during category summarization')
      if (!ALLOW_FALLBACK) throw error
      const fallback = content
        .split('\n')
        .filter((line) => line.trim().startsWith('- '))
        .map((line) => line.replace(/^-\s*/, '').trim())
        .filter(Boolean)
        .slice(0, 3)
      return fallback.join(' • ') || 'Summary not available'
    }
    console.error('Error summarizing category digest:', describeGroqError(error))
    // The batch job tells a failed request from an unusable reply (its
    // breaker counts only the former); the live route keeps the sentinel.
    if (opts?.batch && isGroqTransportFailure(error)) throw new GroqTransportError(error)
    return 'Summary not available'
  }
}

/**
 * Strip Google News RSS source suffix from article titles.
 * Titles often arrive as "Article Title – Source Name" or "Title | Source".
 * The LLM copies these verbatim, producing garbage cluster titles.
 */
export function cleanTitle(title: string): string {
  if (!title) return title
  // Em-dash separator (Google News standard): "Title – Source Name"
  const emDash = title.lastIndexOf(' – ')
  if (emDash > 8) return title.slice(0, emDash).trim()
  // Pipe separator: "Title | Source Name"
  const pipe = title.lastIndexOf(' | ')
  if (pipe > 8) return title.slice(0, pipe).trim()
  return title
}

export async function clusterArticles(articles: Article[]): Promise<StoryCluster[]> {
  const articleSummaries = articles.map((a) => ({
    id: a.id,
    title: cleanTitle(a.title),
    description: (a.description || '').substring(0, 160),
    publishedAt: a.publishedAt,
    source: a.source?.name,
    category: a.category,
  }))

  const prompt = `
You are a news categorization engine. Group only truly similar articles referring to the SAME event.
Return ONLY JSON: {"clusters": [{"clusterTitle": string, "articleIds": string[]}, ...]}.

Strict rules:
- Make a cluster ONLY if there are 2+ highly similar items (near-duplicate titles/descriptions) about a single event.
- Do NOT cluster unrelated topics/categories (e.g., local incidents vs. sports vs. business) together.
- Prefer clusters within ~72 hours; different dates often mean different events.
- If unsure, return {"clusters": []}.
- Cluster titles must be descriptive of the event (avoid generic titles like "Live Coverage").
- Do NOT copy article titles verbatim as cluster titles — synthesize a clean topic title.
- Do NOT include source names (e.g. "BBC", "Reuters", "Fox News") in cluster titles.

Articles JSON:
${JSON.stringify(articleSummaries)}
  `

  const cacheKey = `clusters-${articles
    .map((a) => a.id)
    .sort()
    .join('-')}`

  try {
    const cachedClusters = await getCachedData(cacheKey)
    if (cachedClusters) {
      console.log('📦 Returning cached clusters')
      return cachedClusters
    }

    // First attempt: structured JSON response
    let responseContent: string | undefined
    try {
      const completion = await groqCall('clusterArticles.json', () =>
        getGroq().chat.completions.create({
          messages: [
            {
              role: 'system',
              content:
                'You are a helpful assistant that only responds with valid, well-formed JSON.',
            },
            { role: 'user', content: prompt },
          ],
          model: MODEL_QUALITY,
          temperature: 0.1,
          response_format: { type: 'json_object' },
          // The only call site that was unbounded, so it ran to the model's
          // 65k completion ceiling. Harmless when a cap was just a length
          // limit; with reasoning models it is unmetered spend against a
          // shared TPM budget, and this runs once per cluster chunk. Largest
          // of the eight because it emits a full cluster array.
          max_completion_tokens: 3000 + REASONING_HEADROOM,
        })
      )
      noteIfTruncated('clusterArticles', completion)
      responseContent = completion.choices[0]?.message?.content ?? undefined
    } catch (err: any) {
      const message = err?.message || String(err)
      const code = err?.code || err?.error?.code
      // If the model failed JSON validation, try a fallback call without response_format
      if (code === 'json_validate_failed' || message.includes('json_validate_failed')) {
        console.warn('⚠️ JSON validation failed. Retrying clustering without response_format...')
        const strictPrompt = `Respond ONLY with a JSON object of shape {"clusters": [{"clusterTitle": string, "articleIds": string[]} ...]}. No prose. If unsure, return {"clusters": []}.\nArticles JSON:\n${JSON.stringify(
          articleSummaries
        )}`
        const retry = await groqCall('clusterArticles.retry', () =>
          getGroq().chat.completions.create({
            messages: [
              { role: 'system', content: 'Output valid JSON only. No explanations.' },
              { role: 'user', content: strictPrompt },
            ],
            model: MODEL_QUALITY,
            temperature: 0,
            max_completion_tokens: 800 + REASONING_HEADROOM,
          })
        )
        noteIfTruncated('clusterArticles.retry', retry)
        responseContent = retry.choices[0]?.message?.content ?? undefined
      } else {
        throw err
      }
    }

    if (!responseContent) return []

    // Parse JSON safely, allowing for possible surrounding text
    let responseObject: any
    try {
      responseObject = JSON.parse(responseContent)
    } catch {
      const start = responseContent.indexOf('{')
      const end = responseContent.lastIndexOf('}')
      if (start !== -1 && end !== -1 && end > start) {
        try {
          responseObject = JSON.parse(responseContent.slice(start, end + 1))
        } catch {
          console.warn('⚠️ Failed to parse clustering JSON after fallback. Returning empty.')
          return []
        }
      } else {
        return []
      }
    }

    const clusters = responseObject?.clusters

    if (Array.isArray(clusters)) {
      const validClusters = clusters.filter(
        (c) => c.clusterTitle && Array.isArray(c.articleIds) && c.articleIds.length >= 2
      )

      // Only cache successful results - don't cache empty results which might be due to rate limits
      if (validClusters.length > 0) {
        await setCachedData(cacheKey, validClusters, 600) // Cache for 10 minutes
        console.log(`✅ Successfully clustered and cached ${validClusters.length} clusters`)
      } else {
        console.log('ℹ️ No clusters found - not caching empty result')
      }

      return validClusters
    }

    return []
  } catch (error) {
    if (isRateLimitError(error)) {
      console.warn('⚠️ Rate limit hit during article clustering - not caching this failure')
      throw error // Re-throw rate limit errors to be handled upstream
    }
    console.error('Error clustering articles:', describeGroqError(error))
    return []
  }
}

/**
 * Assess severity for multiple clusters in a single LLM call.
 * Only submits clusters not already in cache; caches each result individually.
 * Returns an array aligned 1:1 with the input clusters array.
 */
export async function batchAssessSeverityLLM(
  clusters: StoryCluster[]
): Promise<Array<{ level: number; label: string; reasons: string[] } | null>> {
  if (clusters.length === 0) return []

  type SeverityResult = { level: number; label: string; reasons: string[] }
  const results: Array<SeverityResult | null> = new Array(clusters.length).fill(null)
  const uncachedIndices: number[] = []

  // Check individual caches first
  await Promise.all(
    clusters.map(async (c, i) => {
      const cacheKey = `sev-llm-${(c.articleIds || []).slice(0, 20).sort().join('-')}`
      const cached = await getCachedData(cacheKey)
      if (cached) {
        results[i] = cached as SeverityResult
      } else {
        uncachedIndices.push(i)
      }
    })
  )

  if (uncachedIndices.length === 0) return results

  // The answer term scales with the batch but a flat headroom does not: at the
  // default top-8 that left the same reasoning budget for 8x the work, the
  // tightest margin of any call here. Computed once so the cap sent to Groq and
  // the number the truncation warning reports cannot drift apart.
  const severityHeadroom = REASONING_HEADROOM * Math.ceil(uncachedIndices.length / 4)

  const briefs = uncachedIndices.map((origIdx, localIdx) => {
    const c = clusters[origIdx]
    const arts = (c.articles || []).slice(0, 4)
    return {
      index: localIdx,
      title: c.clusterTitle,
      size: c.articles?.length || 0,
      headlines: arts.map((a) => a.title).filter(Boolean),
    }
  })

  const prompt = `You are rating the NEWS SEVERITY of multiple story clusters. Return ONLY JSON: {"results": [{"index": number, "level": 0-5, "label": string, "reasons": string[]}, ...]}.

Guidelines:
- 5 War/Conflict: active war, military strikes, widespread violence, military operations.
- 4 Mass Casualty/Deaths: many killed, disasters, major outbreaks, mass casualty events.
- 3 National Politics: policy decisions, elections, government appointments, official diplomacy. NOT personal lifestyle/family matters of officials — those are 0.
- 2 Economy/Markets: financial crises, major trade policy, central bank decisions.
- 1 Tech/Business: product launches, earnings, IPOs, significant corporate news.
- 0 Other: lifestyle, entertainment, sports, personal stories, anything else.

Be conservative: default to the lower level when uncertain. Include one reason per cluster.
Clusters:
${JSON.stringify(briefs)}`

  try {
    const completion = await groqCall('batchAssessSeverityLLM', () =>
      getGroq().chat.completions.create({
        messages: [
          { role: 'system', content: 'Return valid JSON only.' },
          { role: 'user', content: prompt },
        ],
        model: MODEL_FAST,
        temperature: 0.1,
        response_format: { type: 'json_object' },
        max_completion_tokens: 60 * uncachedIndices.length + 100 + severityHeadroom,
      })
    )

    // Defaulting empty content to '{}' parsed cleanly and silently produced
    // level 0 for every cluster — which then got cached for 30 minutes, so war
    // and mass-casualty stories ranked below product launches and stayed there.
    // An empty completion means the model told us nothing; say so and let the
    // catch below leave severities untouched rather than caching zeros.
    noteIfTruncated('batchAssessSeverityLLM', completion, severityHeadroom)
    const content = completion.choices[0]?.message?.content?.trim()
    if (!content) throw new Error('empty completion (no content returned)')
    let obj: any
    try {
      obj = JSON.parse(content)
    } catch {
      const s = content.indexOf('{')
      const e = content.lastIndexOf('}')
      obj = s >= 0 && e > s ? JSON.parse(content.slice(s, e + 1)) : { results: [] }
    }

    const llmResults: any[] = Array.isArray(obj?.results) ? obj.results : []
    // Build a localIdx → result map
    const byLocalIdx = new Map<number, SeverityResult>()
    for (const r of llmResults) {
      if (typeof r?.index === 'number') {
        byLocalIdx.set(r.index, {
          level: Number(r.level) || 0,
          label: typeof r.label === 'string' ? r.label : 'Other',
          reasons: Array.isArray(r.reasons) ? r.reasons.slice(0, 4).map(String) : [],
        })
      }
    }

    // Write results back and cache each one
    await Promise.all(
      uncachedIndices.map(async (origIdx, localIdx) => {
        const sev = byLocalIdx.get(localIdx) ?? { level: 0, label: 'Other', reasons: [] }
        results[origIdx] = sev
        const cacheKey = `sev-llm-${(clusters[origIdx].articleIds || []).slice(0, 20).sort().join('-')}`
        await setCachedData(cacheKey, sev, 1800)
      })
    )
  } catch (e) {
    console.warn('batchAssessSeverityLLM failed; ambiguous clusters will stay as Other', describeGroqError(e))
  }

  return results
}

/**
 * Assess cluster severity using the LLM.
 * Returns an object with {level 0-5, label, reasons[]} where higher is more severe.
 * Cached to limit cost.
 */
export async function assessClusterSeverityLLM(
  cluster: StoryCluster
): Promise<{ level: number; label: string; reasons: string[] }> {
  try {
    const arts = (cluster.articles || []).slice(0, 6)
    const brief = {
      title: cluster.clusterTitle,
      size: cluster.articles?.length || 0,
      headlines: arts.map((a) => ({
        source: a.source?.name,
        title: a.title,
        desc: (a.description || '').slice(0, 200),
        date: a.publishedAt,
      })),
    }

    const cacheKey = `sev-llm-${(cluster.articleIds || []).slice(0, 20).sort().join('-')}`
    const cached = await getCachedData(cacheKey)
    if (cached) return cached

    const prompt = `
You are rating the NEWS SEVERITY of a single event cluster. Output ONLY JSON with keys: level (0-5), label (string), reasons (string array).

Guidelines:
- 5 War/Conflict: active war, missile/drone strikes, widespread violence, military operations.
- 4 Mass Casualty/Deaths: many killed, disasters, major disease outbreaks, mass casualty events.
- 3 National Politics: policy decisions, legislation, elections, government appointments, official state actions, diplomatic relations. NOT personal lifestyle, fashion, travel, or family matters of officials — those are Other (0).
- 2 Economy/Markets: major macroeconomic shifts, financial crises, significant trade policy, central bank decisions.
- 1 Tech/Business: product launches, earnings, IPOs, mergers, significant corporate news.
- 0 Other: lifestyle, entertainment, celebrity, fashion, sports, personal stories about public figures, and anything not clearly captured above.

Be conservative: when in doubt assign the lower level. Justify briefly in reasons. Consider the headlines collectively and recency.
Cluster JSON follows:
${JSON.stringify(brief)}
    `

    const completion = await groqCall('assessClusterSeverityLLM', () =>
      getGroq().chat.completions.create({
        messages: [
          { role: 'system', content: 'Return valid JSON only.' },
          { role: 'user', content: prompt },
        ],
        model: MODEL_FAST,
        temperature: 0.1,
        response_format: { type: 'json_object' },
        max_completion_tokens: 200 + REASONING_HEADROOM,
      })
    )

    // Same reasoning as batchAssessSeverityLLM: an empty completion must not
    // become a cached level-0 verdict.
    noteIfTruncated('assessClusterSeverityLLM', completion)
    const content = completion.choices[0]?.message?.content?.trim()
    if (!content) throw new Error('empty completion (no content returned)')
    let obj: any
    try {
      obj = JSON.parse(content)
    } catch {
      const s = content.indexOf('{')
      const e = content.lastIndexOf('}')
      obj =
        s >= 0 && e > s
          ? JSON.parse(content.slice(s, e + 1))
          : { level: 0, label: 'Other', reasons: [] }
    }
    const out = {
      level: Number(obj?.level) || 0,
      label: typeof obj?.label === 'string' ? obj.label : 'Other',
      reasons: Array.isArray(obj?.reasons) ? obj.reasons.slice(0, 4).map(String) : [],
    }
    await setCachedData(cacheKey, out, 1800)
    return out
  } catch (e) {
    // Bind the cause: without it an exhausted token budget and a 500 look
    // identical in the log, which is how the empty-completion bug hid.
    console.warn('LLM severity failed; defaulting to Other', describeGroqError(e))
    return { level: 0, label: 'Other', reasons: [] }
  }
}

/**
 * Merge highly similar clusters using the LLM (handles paraphrases and cross-language titles).
 * Accepts a list of clusters and a map for looking up article titles/dates.
 * Returns a new list of merged clusters.
 */
export async function mergeClustersByLLM(
  clusters: StoryCluster[],
  articleMap: Map<string, Article>
): Promise<StoryCluster[]> {
  if (clusters.length <= 1) return clusters

  // Build compact briefs for each cluster to keep token usage bounded
  const briefs = clusters.map((c, index) => {
    const arts = (c.articleIds || []).map((id) => articleMap.get(id)).filter(Boolean) as Article[]
    const topTitles = arts.slice(0, 3).map((a) => `${a.source?.name || ''}: ${a.title}`)
    const dates = arts.map((a) => a.publishedAt).filter(Boolean)
    const range = dates.length
      ? `${new Date(Math.min(...dates.map((d) => new Date(d).getTime()))).toISOString()}–${new Date(
          Math.max(...dates.map((d) => new Date(d).getTime()))
        ).toISOString()}`
      : ''
    return {
      index,
      title: c.clusterTitle || '',
      headlines: topTitles,
      dateRange: range,
      size: (c.articleIds || []).length,
    }
  })

  const cacheKey = `llm-merge-${briefs
    .map((b) => b.title)
    .join('|')
    .slice(0, 900)}`
  const cached = await getCachedData(cacheKey)
  if (cached) return cached

  const prompt = `
You are grouping cluster candidates that describe the SAME news event, even across languages and paraphrases.
Return ONLY JSON with shape {"groups": [{"title": string, "indices": number[]} ...]} where indices refer to the input array order.

Rules:
- Group clusters that clearly refer to the same event (same country/location/actors/timing), even if titles are paraphrased or translated.
- Do NOT merge different events.
- Prefer descriptive group titles; reuse an existing title if suitable.
- If a cluster is unique, you may return it as a single-element group.

Input clusters (JSON array with {index,title,headlines,dateRange,size}):
${JSON.stringify(briefs)}
  `

  try {
    const completion = await groqCall('mergeClustersByLLM', () =>
      getGroq().chat.completions.create({
        messages: [
          { role: 'system', content: 'You return strict JSON only.' },
          { role: 'user', content: prompt },
        ],
        model: MODEL_QUALITY,
        temperature: 0.1,
        response_format: { type: 'json_object' },
        max_completion_tokens: 800 + REASONING_HEADROOM,
      })
    )

    // Same guard as the severity sites: '{}' from an empty completion yields
    // zero groups, which is indistinguishable from "nothing to merge" and gets
    // cached as such for 10 minutes without a warning.
    noteIfTruncated('mergeClustersByLLM', completion)
    const content = completion.choices[0]?.message?.content?.trim()
    if (!content) throw new Error('empty completion (no content returned)')
    let obj: any
    try {
      obj = JSON.parse(content)
    } catch {
      const s = content.indexOf('{')
      const e = content.lastIndexOf('}')
      obj = s >= 0 && e > s ? JSON.parse(content.slice(s, e + 1)) : { groups: [] }
    }
    const groups = Array.isArray(obj?.groups) ? obj.groups : []

    // Build merged clusters from groups
    const used = new Set<number>()
    const merged: StoryCluster[] = []
    for (const g of groups) {
      const idxs: number[] = Array.isArray(g?.indices) ? g.indices : []
      if (!idxs.length) continue
      idxs.forEach((i) => used.add(i))
      const unionIds = Array.from(new Set(idxs.flatMap((i) => clusters[i]?.articleIds || [])))
      const titleCandidates = idxs
        .map((i) => clusters[i]?.clusterTitle || '')
        .filter(Boolean)
        .sort((a, b) => b.length - a.length)
      const title = (g?.title && String(g.title)) || titleCandidates[0] || 'Merged Event'
      merged.push({ clusterTitle: title, articleIds: unionIds })
    }

    // Add any clusters not mentioned in groups as singletons
    for (let i = 0; i < clusters.length; i++) {
      if (!used.has(i)) merged.push(clusters[i])
    }

    await setCachedData(cacheKey, merged, 600)
    return merged
  } catch (error) {
    console.warn('LLM merge failed, returning original clusters', describeGroqError(error))
    return clusters
  }
}
