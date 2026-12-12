import { createHash } from 'crypto'
import { describeGroqError, isGroqTransportFailure } from '@/lib/ai/groqErrors'
import type { JsonBatchCall, VerdictCache } from './mergeJudge'

/**
 * Same-event dedupe of the homepage's top cards. The clustering sometimes
 * leaves one event split over two cards (a hearing announced vs the hearing
 * itself, a warning vs the agency's own statement); no similarity, entity,
 * title or time rule separates those from distinct pairs on the same people
 * or topic, so the decision comes from the model: ONE batched call per run
 * over the top TOP_DEDUPE_CARDS cards, asking which cards report the same
 * single event. Pure apart from the injected call and cache, so tests mock
 * both.
 *
 * The reply is validated strictly (parseTopDedupeReply): anything malformed
 * means no groups at all. A valid verdict is cached for TOP_DEDUPE_CACHE_TTL_SECONDS
 * under a hash of the card ids, so a rerun over the same top cards pays nothing.
 */

/** Cards sent to the model: the homepage's first N, in page order. */
export const TOP_DEDUPE_CARDS = 20
export const TOP_DEDUPE_MAX_CALLS_ENV = 'TOP_DEDUPE_MAX_CALLS'
export const DEFAULT_TOP_DEDUPE_MAX_CALLS = 1
/** Member headlines shown per card besides its title. */
export const TOP_DEDUPE_HEADLINES_PER_CARD = 3
/**
 * A group larger than this is not one split event but a model lumping a
 * topic together: the whole reply is rejected.
 */
export const TOP_DEDUPE_MAX_GROUP = 4
/** The homepage window: a verdict over the same top cards is reused within it. */
export const TOP_DEDUPE_CACHE_TTL_SECONDS = 48 * 3600
/** Bumped with the prompt, so verdicts from an older prompt are not reused. */
export const TOP_DEDUPE_CACHE_PREFIX = 'top-dedupe:v2:'
const TOP_DEDUPE_ANSWER_TOKENS = 400

export interface DedupeCard {
  id: string
  title: string
  /** A few member headlines (other than the title). */
  headlines: string[]
}

export interface TopDedupeDecision {
  /** Groups of card ids reporting one event (each 2+ ids, disjoint). */
  groups: string[][]
  /** Where the groups came from; 'none' means nothing was decided. */
  source: 'cache' | 'model' | 'none'
  calls: number
  /** Why nothing was decided (source 'none'). */
  reason?: string
  /** The call failed on transport (timeout, 5xx, connection). */
  transportFailure?: boolean
}

export interface TopFold {
  winnerId: string
  loserIds: string[]
}

/** Cache key: a hash of the sorted card ids, so page order does not matter. */
export function topDedupeKey(ids: string[]): string {
  const sorted = [...new Set(ids)].sort()
  return TOP_DEDUPE_CACHE_PREFIX + createHash('sha256').update(sorted.join('\n')).digest('hex')
}

export const TOP_DEDUPE_SYSTEM =
  'You are a news desk editor removing duplicate cards from a front page. Reply with JSON only.'

export function buildTopDedupePrompt(cards: DedupeCard[]): string {
  const q = (s: string) => `"${s.replace(/\s+/g, ' ').trim().replace(/"/g, "'")}"`
  const body = cards
    .map((c, i) => {
      const extra = c.headlines.slice(0, TOP_DEDUPE_HEADLINES_PER_CARD).map((h) => `\n   - ${q(h)}`)
      return `${i + 1}. ${q(c.title)}${extra.join('')}`
    })
    .join('\n')
  return `Below are the numbered cards of a news front page, each with its title and a few of its member headlines.
Find groups of cards that report the SAME single event: the same hearing, testimony, speech, release, announcement, vote, ruling, deal, attack or incident. Reactions to, quotes from and follow-ups of that same event count as the same event.
One event is often headlined through different actors: a government agency's warning and the companies joining or endorsing that same warning are one announcement, so group those cards.
Do NOT group cards that only share a topic, a person, a company or a country but report different events (for example, a politician backing a CEO versus that CEO's hearing are different events). A separate decision or statement about the same person, such as an official on their security clearance, a referral to prosecutors or a missed filing deadline, is a different event from the hearing. When unsure, leave the cards apart.
Most pages have no such group; an empty list is the usual answer.
Return exactly {"groups":[[3,7]]} with each group listing card numbers, or {"groups":[]} when there are none. A card appears in at most one group.

${body}`
}

/**
 * The groups in a reply, as 0-based card indices, or null when the reply is
 * anything but a well-formed answer: not JSON, no `groups` array, a group
 * that is not an array of 2..TOP_DEDUPE_MAX_GROUP distinct integers in 1..n,
 * or a card in two groups. One bad group voids the whole reply.
 */
export function parseTopDedupeReply(text: string | null | undefined, n: number): number[][] | null {
  if (!text) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  const groups = (parsed as { groups?: unknown } | null)?.groups
  if (!Array.isArray(groups)) return null
  const seen = new Set<number>()
  const out: number[][] = []
  for (const group of groups) {
    if (!Array.isArray(group) || group.length < 2 || group.length > TOP_DEDUPE_MAX_GROUP) return null
    const indices: number[] = []
    for (const id of group) {
      if (typeof id !== 'number' || !Number.isInteger(id) || id < 1 || id > n) return null
      if (seen.has(id)) return null
      seen.add(id)
      indices.push(id - 1)
    }
    out.push(indices)
  }
  return out
}

/** A cached verdict, or null when it is malformed or names a card not on the page. */
function parseCachedGroups(raw: string | null, ids: Set<string>): string[][] | null {
  if (!raw) return null
  try {
    const groups = (JSON.parse(raw) as { groups?: unknown })?.groups
    if (!Array.isArray(groups)) return null
    const ok = groups.every(
      (g) =>
        Array.isArray(g) && g.length >= 2 && g.every((id) => typeof id === 'string' && ids.has(id))
    )
    return ok ? (groups as string[][]) : null
  } catch {
    return null
  }
}

/**
 * Folds per group: the card earliest in `pageOrder` wins, the rest fold into
 * it. Ids not on the page are ignored; a group left with one card is dropped.
 */
export function foldsFromGroups(groups: string[][], pageOrder: string[]): TopFold[] {
  const position = new Map(pageOrder.map((id, i) => [id, i]))
  const used = new Set<string>()
  const folds: TopFold[] = []
  for (const group of groups) {
    const ids = [...new Set(group)]
      .filter((id) => position.has(id) && !used.has(id))
      .sort((a, b) => position.get(a)! - position.get(b)!)
    if (ids.length < 2) continue
    ids.forEach((id) => used.add(id))
    folds.push({ winnerId: ids[0], loserIds: ids.slice(1) })
  }
  return folds.sort((a, b) => position.get(a.winnerId)! - position.get(b.winnerId)!)
}

/**
 * The same-event groups among `cards`: from the cache when this exact set of
 * cards was decided before, else from at most one model call (none when
 * `maxCalls` is 0 or there is no call). Never throws; a failed or malformed
 * reply decides nothing and is not cached.
 */
export async function decideTopGroups(
  cards: DedupeCard[],
  opts: { call?: JsonBatchCall | null; cache?: VerdictCache | null; maxCalls?: number }
): Promise<TopDedupeDecision> {
  const none = (reason: string, calls = 0): TopDedupeDecision => ({ groups: [], source: 'none', calls, reason })
  const maxCalls = Math.max(0, opts.maxCalls ?? DEFAULT_TOP_DEDUPE_MAX_CALLS)
  if (maxCalls === 0) return none('disabled')
  if (cards.length < 2) return none('fewer than 2 cards')
  const ids = cards.map((c) => c.id)
  const key = topDedupeKey(ids)
  if (opts.cache) {
    let raw: string | null = null
    try {
      raw = await opts.cache.get(key)
    } catch {
      raw = null
    }
    const cached = parseCachedGroups(raw, new Set(ids))
    if (cached) return { groups: cached, source: 'cache', calls: 0 }
  }
  if (!opts.call) return none('no LLM')
  let reply: string | null
  try {
    reply = await opts.call(
      TOP_DEDUPE_SYSTEM,
      buildTopDedupePrompt(cards),
      TOP_DEDUPE_ANSWER_TOKENS
    )
  } catch (error) {
    console.warn('⚠️ top dedupe call failed; nothing folded:', describeGroqError(error))
    return { ...none('call failed', 1), transportFailure: isGroqTransportFailure(error) }
  }
  const parsed = parseTopDedupeReply(reply, cards.length)
  if (!parsed) return none('malformed reply', 1)
  const groups = parsed.map((g) => g.map((i) => ids[i]))
  if (opts.cache) {
    try {
      await opts.cache.set(key, JSON.stringify({ groups }), TOP_DEDUPE_CACHE_TTL_SECONDS)
    } catch {
      // A lost cache write only costs a repeat call next run
    }
  }
  return { groups, source: 'model', calls: 1 }
}
