import { Article, StoryCluster } from '@/types'
import { clsx, type ClassValue } from 'clsx'
import { twMerge } from 'tailwind-merge'
import { computeKeywordScore, TOPIC_KEYWORDS } from '../topics'
import { ENV_DEFAULTS, envInt } from '@/lib/config/env'
import { shouldPersistSummaryToCache } from '@/lib/ai/summaryCache'
import { sliceWholeCodePoints } from './codePoints'

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

export function formatPublishedLabel(dateString: string | undefined): string {
  if (!dateString) return ''
  try {
    return new Date(dateString).toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    })
  } catch {
    return ''
  }
}

/**
 * Simple hash function for generating deterministic IDs from strings
 * Uses bit shifting and character codes to create collision-resistant hashes
 */
export function simpleHash(input: string): string {
  let hash = 0
  for (let i = 0; i < input.length; i++) {
    const char = input.charCodeAt(i)
    hash = (hash << 5) - hash + char
    hash = hash & hash // Convert to 32-bit integer
  }
  return Math.abs(hash).toString(36) // Convert to base36 string
}

export const getParamString = (v: string | string[] | undefined): string | undefined => {
  if (typeof v === 'string') return v
  if (Array.isArray(v)) return v[0]
  return undefined
}

// Aliases to map UI topic names to feed categories
const CATEGORY_ALIASES: Record<string, string[]> = {
  'Artificial Intelligence': ['AI', 'Artificial Intelligence'],
  Technology: ['Technology'],
  Business: ['Business'],
  Science: ['Science'],
  World: ['World', 'World News'],
  Politics: ['Politics', 'US Politics'],
  Climate: ['Environment', 'Climate'],
  Health: ['Health'],
  Crypto: ['Crypto', 'Cryptocurrency'],
}

/**
 * Reverse of CATEGORY_ALIASES: the UI topic a feed/story category belongs to
 * ('World News' → 'World', 'Environment' → 'Climate'). Returns null when the
 * category maps to no topic. Callers that need the topic the client will
 * actually click must use this rather than keyword matching — topic keywords
 * describe article text, not category names.
 */
export function topicForCategory(category: string): string | null {
  const trimmed = category.trim()
  if (!trimmed) return null
  // Defined via categoryMatches — the predicate filterByTopic itself uses — so
  // the mapping is round-trip consistent by construction: if this returns T,
  // filterByTopic(..., T) is guaranteed to include this category's clusters.
  // Deriving it any other way can point a digest at a disjoint cluster set
  // (e.g. category 'Politics' is NOT included under topic 'US Politics').
  return Object.keys(TOPIC_KEYWORDS).find((topic) => categoryMatches(topic, trimmed)) ?? null
}

function categoryMatches(topic: string, category?: string): boolean {
  if (!category) return false
  const t = topic.toLowerCase()
  const c = category.trim().toLowerCase()
  const aliases = (CATEGORY_ALIASES[topic] || [topic]).map((x) => x.toLowerCase())
  return c === t || aliases.includes(category) || aliases.includes(c)
}

function getDominantCategoryFromCluster(cluster: StoryCluster): string | undefined {
  const freq = new Map<string, number>()
  for (const a of cluster.articles || []) {
    if (!a?.category) continue
    freq.set(a.category, (freq.get(a.category) || 0) + 1)
  }
  let best: string | undefined
  let bestCount = -1
  for (const [cat, count] of freq.entries()) {
    if (count > bestCount) {
      best = cat
      bestCount = count
    }
  }
  return best
}

export const filterByTopic = (
  clusters: StoryCluster[],
  unclustered: Article[],
  topic: string | undefined
) => {
  if (!topic) return { clusters, unclustered }

  const clusterOk = (c: StoryCluster) => {
    const dominant = getDominantCategoryFromCluster(c) || c.articles?.[0]?.category
    return categoryMatches(topic, dominant)
  }

  const articleOk = (a: Article) => categoryMatches(topic, a.category)

  return {
    clusters: clusters.filter(clusterOk).sort((a, b) => {
      const ta = [
        a.clusterTitle,
        ...(a.articles || []).map((x) => `${x.title} ${x.description || ''}`),
      ].join(' ')
      const tb = [
        b.clusterTitle,
        ...(b.articles || []).map((x) => `${x.title} ${x.description || ''}`),
      ].join(' ')
      return computeKeywordScore(topic, tb) - computeKeywordScore(topic, ta)
    }),
    unclustered: unclustered
      .filter(articleOk)
      .sort(
        (a, b) =>
          computeKeywordScore(topic, `${b.title} ${b.description || ''}`) -
          computeKeywordScore(topic, `${a.title} ${a.description || ''}`)
      ),
  }
}

export interface CategorySummaryPayload {
  id: string
  content: string
  articleCount: number
}

const CARD_SUMMARY_MAX_CHARS = 240

/**
 * Cuts `text` to at most `max` UTF-16 units at a word boundary, adding "…"
 * when cut. Never splits a surrogate pair (an emoji straddling the cut).
 */
export function clipAtWord(text: string, max: number): string {
  if (text.length <= max) return text
  const cut = sliceWholeCodePoints(text, 0, max - 1)
  const space = cut.lastIndexOf(' ')
  // Bounded input (< max chars), so the trailing-punctuation trim is cheap.
  const head = (space > max * 0.5 ? cut.slice(0, space) : cut).replace(/[\s,;:.]+$/, '')
  return `${head}…`
}

/**
 * The text a collapsed story card shows, with no LLM call: the stored short
 * summary, else the stored long summary (failure sentinels and the
 * joined-headline rate-limit filler excluded), clipped. '' when neither exists.
 */
export function getCardSummary(cluster: StoryCluster): string {
  const short = typeof cluster.shortSummary === 'string' ? cluster.shortSummary.trim() : ''
  if (short) return clipAtWord(short, CARD_SUMMARY_MAX_CHARS)
  const long = typeof cluster.summary === 'string' ? cluster.summary.replace(/\s+/g, ' ').trim() : ''
  if (isUsableClusterSummary(long)) return clipAtWord(long, CARD_SUMMARY_MAX_CHARS)
  return ''
}

/** A stored cluster summary worth showing: not a sentinel, not " • "-joined headlines. */
export function isUsableClusterSummary(summary: unknown): summary is string {
  return typeof summary === 'string' && shouldPersistSummaryToCache(summary) && !summary.includes(' • ')
}

export interface CategoryDigest {
  lede: string
  takeaways: string[]
}

export function parseCategoryDigestSummary(summary: string | undefined): CategoryDigest {
  const normalized = (summary || '').trim()
  if (!normalized) return { lede: '', takeaways: [] }

  try {
    const parsed = JSON.parse(normalized)
    if (parsed && typeof parsed === 'object') {
      const lede = typeof parsed.lede === 'string' ? parsed.lede.trim() : ''
      const takeaways = Array.isArray(parsed.takeaways)
        ? parsed.takeaways
            .map((item: unknown) => (typeof item === 'string' ? item.trim() : ''))
            .filter(Boolean)
            .slice(0, 3)
        : []
      if (lede || takeaways.length) {
        return { lede, takeaways }
      }
    }
  } catch {}

  const sentences = normalized
    .replace(/\s+/g, ' ')
    .split(/(?<=[.!?])\s+/)
    .map((part) => part.trim())
    .filter(Boolean)

  if (sentences.length === 0) return { lede: normalized, takeaways: [] }

  return {
    lede: sentences[0],
    takeaways: sentences.slice(1, 3),
  }
}

/**
 * Build a normalized payload for category-level summaries using top clusters and headlines.
 */
export function buildCategorySummaryPayload(
  label: string,
  clusters: StoryCluster[],
  unclustered: Article[],
  options?: {
    maxClusters?: number
    maxArticlesPerCluster?: number
    maxStandaloneArticles?: number
  }
): CategorySummaryPayload | null {
  const topicLabel = label.trim() || 'Trending'
  if (!clusters.length && !unclustered.length) return null

  const { maxClusters = 4, maxArticlesPerCluster = 3, maxStandaloneArticles = 4 } = options || {}

  const seen = new Set<string>()
  const orderedArticles: Article[] = []
  const addArticle = (article: Article | undefined) => {
    if (!article?.id) return
    if (seen.has(article.id)) return
    seen.add(article.id)
    orderedArticles.push(article)
  }

  const sanitize = (input: string | undefined, fallback = ''): string =>
    (input || fallback)
      .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, ' ')
      .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()

  const truncate = (input: string, max = 260) =>
    input.length <= max ? input : `${input.slice(0, max - 3)}...`

  const clusterSections: string[] = []
  const topClusters = clusters.slice(0, Math.max(0, maxClusters))

  topClusters.forEach((cluster, index) => {
    const lines: string[] = []
    lines.push(`${index + 1}. ${cluster.clusterTitle}`)
    lines.push(`Articles: ${(cluster.articles || []).length}`)
    if (cluster.severity?.label && cluster.severity.label !== 'Other') {
      lines.push(`Weight: ${cluster.severity.label}`)
    }

    const articles = (cluster.articles || []).slice(0, Math.max(1, maxArticlesPerCluster))
    articles.forEach((article) => addArticle(article))

    const cue = cluster.summary
      ? truncate(sanitize(cluster.summary), 240)
      : truncate(
          articles
            .map((article) => sanitize(article.title))
            .filter(Boolean)
            .slice(0, 2)
            .join(' | '),
          200
        )

    if (cue) lines.push(`Cue: ${cue}`)

    clusterSections.push(lines.join('\n'))
  })

  const standaloneLines: string[] = []
  for (const article of unclustered) {
    if (standaloneLines.length >= Math.max(0, maxStandaloneArticles)) break
    const before = seen.size
    addArticle(article)
    if (seen.size === before) continue
    const snippet = truncate(
      sanitize(article.description || article.content || '', 'No description provided.'),
      220
    )
    const source = article.source?.name ? ` (${article.source.name})` : ''
    standaloneLines.push(`- ${article.title}${source}: ${snippet}`)
  }

  if (orderedArticles.length === 0) return null

  const sections: string[] = []
  sections.push(`Topic: ${topicLabel}`)

  if (clusterSections.length) {
    sections.push(
      'Top clusters (use these to infer the dominant day-level themes, not to restate each headline):\n' +
        clusterSections.join('\n\n')
    )
  }

  if (standaloneLines.length) {
    sections.push('Additional headlines:\n' + standaloneLines.join('\n'))
  }

  const content = sections.join('\n\n')

  if (!content || content.length < 40) return null

  const signature = orderedArticles.map((a) => a.id).join('|')
  const cacheId = `category-${simpleHash(`${topicLabel}|${signature}`)}`

  return {
    id: cacheId,
    content,
    articleCount: orderedArticles.length,
  }
}

/**
 * Get the cache TTL from the environment variable
 * @returns The cache TTL in seconds
 */
export const getCacheTtl = (): number => {
  return envInt('CACHE_TTL_SECONDS', ENV_DEFAULTS.cacheTtlSeconds)
}
