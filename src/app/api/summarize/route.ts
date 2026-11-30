import { NextResponse } from 'next/server'
import { getCachedSummary, setCachedSummary } from '@/lib/cache'
import { summarizeCategoryDigest, summarizeCluster } from '@/lib/ai/groq'
import { describeGroqError } from '@/lib/ai/groqErrors'
import {
  CATEGORY_ID_PATTERN,
  CLUSTER_ID_PATTERN,
  MAX_CLUSTER_MEMBER_COUNT,
  getClusterMemberCacheId,
  getSummaryCacheKey,
  shouldPersistSummaryToCache,
} from '@/lib/ai/summaryCache'
import {
  acquireGenerationLock,
  checkClientLimit,
  consumeBudget,
  getClientKey,
  peekBudget,
  releaseGenerationLock,
} from '@/lib/ai/summaryGuard'
import {
  loadServedSnapshot,
  resolveCategorySource,
  resolveClusterSource,
} from '@/lib/ai/summarySources'
import { TOPIC_KEYWORDS } from '@/lib/topics'
import { getCacheTtl } from '@/lib/utils'
import { isProjectPaused } from '@/lib/config/projectState'

const MAX_BODY_BYTES = 1024
const UNAVAILABLE_RETRY_AFTER_SECONDS = 30

type SummarizeRequest =
  | { kind: 'cluster'; id: string; n: number }
  | { kind: 'category'; topic: string; id: string }

function jsonError(error: string, status: number, retryAfter?: number) {
  const headers: Record<string, string> = {}
  if (retryAfter !== undefined) headers['Retry-After'] = String(retryAfter)
  return NextResponse.json({ error }, { status, headers })
}

const unavailable = () =>
  jsonError('Summaries are temporarily unavailable', 503, UNAVAILABLE_RETRY_AFTER_SECONDS)

/** Reads at most MAX_BODY_BYTES; null when the body is larger. */
async function readBoundedBody(request: Request): Promise<string | null> {
  const declared = Number(request.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return null
  if (!request.body) return ''
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {})
      return null
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key))
}

function parseSummarizeRequest(value: unknown): SummarizeRequest | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const body = value as Record<string, unknown>
  if (body.kind === 'cluster') {
    if (!hasOnlyKeys(body, ['kind', 'id', 'n'])) return null
    const { id, n } = body
    if (typeof id !== 'string' || !CLUSTER_ID_PATTERN.test(id)) return null
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > MAX_CLUSTER_MEMBER_COUNT) {
      return null
    }
    return { kind: 'cluster', id, n }
  }
  if (body.kind === 'category') {
    if (!hasOnlyKeys(body, ['kind', 'topic', 'id'])) return null
    const { topic, id } = body
    if (typeof topic !== 'string' || (topic !== '' && !Object.hasOwn(TOPIC_KEYWORDS, topic))) {
      return null
    }
    if (typeof id !== 'string' || !CATEGORY_ID_PATTERN.test(id)) return null
    return { kind: 'category', topic, id }
  }
  return null
}

// Throws when the summary store is unavailable; callers return 503.
// A non-string value is re-serialized (the store keeps TEXT, so this only
// guards against a future store that parses JSON on read).
async function readCachedSummary(cacheKey: string): Promise<string | null> {
  const cached: unknown = await getCachedSummary(cacheKey)
  const summary =
    cached === null || cached === undefined
      ? null
      : typeof cached === 'string'
        ? cached
        : JSON.stringify(cached)
  return shouldPersistSummaryToCache(summary) ? summary : null
}

async function resolveRequest(req: SummarizeRequest) {
  const snapshot = await loadServedSnapshot()
  if (!snapshot) return { status: 'not-found' as const }
  if (req.kind === 'cluster') {
    const source = resolveClusterSource(snapshot, req.id)
    if (!source) return { status: 'not-found' as const }
    if (source.storedSummary) return { status: 'stored' as const, summary: source.storedSummary }
    return {
      status: 'generate' as const,
      serverKey: getSummaryCacheKey(
        'cluster',
        getClusterMemberCacheId(source.clusterId, source.memberCount)
      ),
      generate: () =>
        summarizeCluster(source.articles, 'long', { fallbackOnLimit: false, skipCache: true }),
    }
  }
  const source = resolveCategorySource(snapshot, req.topic)
  if (!source) return { status: 'not-found' as const }
  if (source.storedDigest) return { status: 'stored' as const, summary: source.storedDigest }
  return {
    status: 'generate' as const,
    serverKey: getSummaryCacheKey('category', source.id),
    generate: () => summarizeCategoryDigest(source.content, { fallbackOnLimit: false }),
  }
}

export async function POST(request: Request) {
  // 1. Project paused
  if (isProjectPaused()) {
    return NextResponse.json(
      { error: 'Project paused. AI summarization has been disabled.' },
      { status: 410 }
    )
  }

  try {
    // 2. Size and shape
    const contentType = request.headers.get('content-type') || ''
    if (!/^application\/json\b/i.test(contentType.trim())) {
      return jsonError('Invalid request', 400)
    }
    let text: string | null
    try {
      text = await readBoundedBody(request)
    } catch {
      return jsonError('Invalid request', 400)
    }
    if (text === null) return jsonError('Request too large', 413)
    let parsedBody: unknown
    try {
      parsedBody = JSON.parse(text)
    } catch {
      return jsonError('Invalid request', 400)
    }
    const req = parseSummarizeRequest(parsedBody)
    if (!req) return jsonError('Invalid request', 400)

    // 3. Cache lookup on the client's key (a read-only hint)
    const hintKey =
      req.kind === 'cluster'
        ? getSummaryCacheKey('cluster', getClusterMemberCacheId(req.id, req.n))
        : getSummaryCacheKey('category', req.id)
    let hintHit: string | null
    try {
      hintHit = await readCachedSummary(hintKey)
    } catch (error) {
      console.error('❌ [Summarize] Summary store unavailable:', (error as Error)?.message ?? error)
      return unavailable()
    }
    if (hintHit) return NextResponse.json({ summary: hintHit })

    const now = Date.now()

    // 4. Per-client limit
    try {
      const clientGate = await checkClientLimit(getClientKey(request.headers), now)
      if (!clientGate.ok) return jsonError('Too many requests', 429, clientGate.retryAfter)
    } catch (error) {
      console.error('❌ [Summarize] Limit store unavailable:', (error as Error)?.message ?? error)
      return unavailable()
    }

    // 5. Resolve the content from the served snapshot. Any throw here is a
    // 503 and happens before the lock and budget are touched.
    let resolved:
      | { status: 'not-found' }
      | { status: 'stored'; summary: string }
      | { status: 'generate'; serverKey: string; generate: () => Promise<string> }
    try {
      resolved = await resolveRequest(req)
    } catch (error) {
      console.error('❌ [Summarize] Could not resolve content:', (error as Error)?.message ?? error)
      return unavailable()
    }
    if (resolved.status === 'not-found') return jsonError('Not found', 404)
    if (resolved.status === 'stored') return NextResponse.json({ summary: resolved.summary })
    const { serverKey, generate } = resolved

    // 6. Cache lookup on the server-derived key
    if (serverKey !== hintKey) {
      let serverHit: string | null
      try {
        serverHit = await readCachedSummary(serverKey)
      } catch (error) {
        console.error(
          '❌ [Summarize] Summary store unavailable:',
          (error as Error)?.message ?? error
        )
        return unavailable()
      }
      if (serverHit) return NextResponse.json({ summary: serverHit })
    }

    try {
      // 7. Budget peek (read-only)
      const peek = await peekBudget(now)
      if (!peek.ok) return jsonError('Summaries are paused for now', 503, peek.retryAfter)

      // 8. Single-flight lock
      const lock = await acquireGenerationLock(serverKey)
      if (!lock.ok) return jsonError('Summary in progress', 429, lock.retryAfter)

      // 9. Budget count
      const budget = await consumeBudget(now)
      if (!budget.ok) {
        await releaseGenerationLock(serverKey)
        return jsonError('Summaries are paused for now', 503, budget.retryAfter)
      }
    } catch (error) {
      console.error('❌ [Summarize] Limit store unavailable:', (error as Error)?.message ?? error)
      return unavailable()
    }

    // 10. Generate; the lock is kept on failure
    let summary: string
    try {
      summary = await generate()
    } catch (error) {
      console.error(
        `❌ [Summarize] ${req.kind} generation failed:`,
        // Groq errors: status, code and a 200-char message only.
        describeGroqError(error)
      )
      return jsonError('Summary unavailable', 502)
    }

    // The generators return sentinel strings instead of throwing; those are a
    // failure, not a summary.
    if (!shouldPersistSummaryToCache(summary)) {
      return jsonError('Summary unavailable', 502)
    }

    // setCachedSummary logs and drops a failed write; the summary is still returned
    await setCachedSummary(serverKey, summary, getCacheTtl()).catch(() => {})
    return NextResponse.json({ summary })
  } catch (error) {
    console.error('❌ [Summarize] Request failed:', (error as Error)?.message ?? error)
    return jsonError('Failed to generate summary', 500)
  }
}
