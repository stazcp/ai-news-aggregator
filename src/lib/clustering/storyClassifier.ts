import { TOPIC_KEYWORDS } from '@/lib/topics'
import {
  describeGroqError,
  isGroqAuthError,
  isGroqRateLimitError,
  isGroqTransportFailure,
} from '@/lib/ai/groqErrors'
import type { JsonBatchCall } from './mergeJudge'

/**
 * Batched LLM classification of homepage stories: per story a `category`
 * from the site's fixed topic list (the topic tabs, TOPIC_KEYWORDS) and a
 * `kind`. The ranking uses the kind (storyRanking): shopping and newscast
 * roundups rank at a quarter, sports never leads. Pure apart from the
 * injected call.
 */

export const STORY_KINDS = ['news', 'sports', 'shopping', 'newscast-roundup'] as const
export type StoryKind = (typeof STORY_KINDS)[number]
/** The site's fixed topic list: the topic tabs. */
export const STORY_TOPICS: readonly string[] = Object.keys(TOPIC_KEYWORDS)
export const CLASSIFY_STORIES_PER_CALL = 30
export const DEFAULT_CLASSIFY_MAX_CALLS = 3
export const CLASSIFY_MAX_CALLS_ENV = 'STORY_CLASSIFY_MAX_CALLS'
const CLASSIFY_ANSWER_TOKENS = 1400
const CLASSIFY_HEADLINES = 4

export interface ClassifyInput {
  id: string
  headlines: string[]
}

export interface Classification {
  /** A STORY_TOPICS entry, or null when the reply gave none that is valid. */
  category: string | null
  kind: StoryKind
}

export interface ClassifyStats {
  stories: number
  calls: number
  classified: number
  failures: number
  /** Stories left unclassified by the ceiling, a missing key or a failure. */
  skipped: number
  stopped?: string
}

const CLASSIFY_SYSTEM = 'You are a news desk editor classifying stories. Reply with JSON only.'

export function buildClassifyPrompt(stories: ClassifyInput[]): string {
  const body = stories
    .map(
      (s, i) =>
        `Story ${i + 1}\n${s.headlines
          .slice(0, CLASSIFY_HEADLINES)
          .map((h) => `  - "${h.replace(/"/g, "'")}"`)
          .join('\n')}`
    )
    .join('\n\n')
  return `Classify each story from its headlines.
category: exactly one of ${STORY_TOPICS.map((t) => `"${t}"`).join(', ')}.
kind: exactly one of "news" (a news event), "sports" (games, players, teams, leagues, betting), "shopping" (deals, sales, product discounts, buying guides, gift lists), "newscast-roundup" (a broadcast rundown or digest of several unrelated stories).
Return exactly {"stories":[{"story":1,"category":"World","kind":"news"}]} with one entry per story.

${body}`
}

/** Valid classifications by story id; a missing or invalid entry is simply absent. */
export function parseClassifyReply(
  text: string | null | undefined,
  ids: string[]
): Map<string, Classification> {
  const out = new Map<string, Classification>()
  if (!text) return out
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return out
  }
  const entries = (parsed as { stories?: unknown })?.stories
  if (!Array.isArray(entries)) return out
  const topics = new Map(STORY_TOPICS.map((t) => [t.toLowerCase(), t]))
  for (const entry of entries) {
    const n = (entry as { story?: unknown })?.story
    const kind = (entry as { kind?: unknown })?.kind
    const category = (entry as { category?: unknown })?.category
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > ids.length) continue
    if (typeof kind !== 'string' || !(STORY_KINDS as readonly string[]).includes(kind)) continue
    const id = ids[n - 1]
    if (out.has(id)) continue
    out.set(id, {
      kind: kind as StoryKind,
      category: typeof category === 'string' ? topics.get(category.trim().toLowerCase()) ?? null : null,
    })
  }
  return out
}

/** Classifies up to maxCalls x CLASSIFY_STORIES_PER_CALL stories, in input order. */
export async function classifyStories(
  stories: ClassifyInput[],
  opts: { call?: JsonBatchCall | null; maxCalls?: number }
): Promise<{ results: Map<string, Classification>; stats: ClassifyStats }> {
  const maxCalls = Math.max(0, opts.maxCalls ?? DEFAULT_CLASSIFY_MAX_CALLS)
  const results = new Map<string, Classification>()
  const stats: ClassifyStats = { stories: stories.length, calls: 0, classified: 0, failures: 0, skipped: 0 }
  for (let start = 0; start < stories.length; start += CLASSIFY_STORIES_PER_CALL) {
    const batch = stories.slice(start, start + CLASSIFY_STORIES_PER_CALL)
    if (!opts.call || stats.stopped || stats.calls >= maxCalls) {
      stats.skipped += batch.length
      continue
    }
    stats.calls++
    try {
      const reply = await opts.call(CLASSIFY_SYSTEM, buildClassifyPrompt(batch), CLASSIFY_ANSWER_TOKENS)
      const parsed = parseClassifyReply(
        reply,
        batch.map((s) => s.id)
      )
      for (const [id, c] of parsed) results.set(id, c)
      stats.classified += parsed.size
      stats.skipped += batch.length - parsed.size
    } catch (error) {
      stats.failures++
      stats.skipped += batch.length
      if (isGroqAuthError(error)) stats.stopped = 'auth'
      else if (isGroqRateLimitError(error)) stats.stopped = 'rate limit'
      // Timeout / 5xx / connection error: stop rather than wait out every batch
      else if (isGroqTransportFailure(error)) stats.stopped = 'transport'
      console.warn('⚠️ story classification call failed; stories stay unclassified:', describeGroqError(error))
    }
  }
  return { results, stats }
}
