/**
 * Homepage story ranking, computed at read time from each story's live
 * member rows (never from story_clusters.score, which is frozen at the last
 * run that touched the story). All of it is plain JS over rows the selection
 * query already returned.
 *
 *   rank = ln(1 + sum over counted outlets of 0.5 ^ (age of that outlet's
 *          counted article / RANK_HALF_LIFE_HOURS))
 *        x ROUNDUP_RANK_FACTOR when the story is shopping or a newscast roundup
 *
 * Counted articles (countedArticles): members published within
 * BREADTH_WINDOW_HOURS of the anchor; per normalised headline only its
 * earliest article (a reprint or an aggregator re-post adds nothing and
 * cannot refresh a story); per outlet its newest remaining article. Breadth
 * and freshness are one term: a day-old story whose last three articles
 * trickled in keeps only those three outlets at full weight.
 *
 * Order: rank desc, newest counted article desc, id asc.
 *
 * Kind: the LLM classification stored on the story (storyClassifier: news,
 * sports, shopping, newscast-roundup). Without one, the regex roundup and
 * sports detectors (roundups.ts) stand in.
 *
 * Kept free of Next imports so the ingest scripts can load it under tsx.
 */
import { isShoppingRoundupStory, isSportsStory } from '@/lib/clustering/roundups'

/** Hours for one outlet's contribution to halve (8h held up best across three replayed windows). */
export const RANK_HALF_LIFE_HOURS = 8
/** Only members published this many hours before the anchor are counted. */
export const BREADTH_WINDOW_HOURS = 48
/** Rank multiplier for a shopping or newscast-roundup story. */
export const ROUNDUP_RANK_FACTOR = 0.25
/**
 * A card at least this share inside another shown card is the same event
 * again: the smaller of the two is hidden (see dropContainedStories).
 */
export const CONTAINMENT_HIDE_RATIO = 0.5
/** Distinct counted outlets a story needs for the page when enough such stories exist... */
export const PAGE_MIN_OUTLETS = 3
/** ...otherwise the page is filled, in rank order, from stories with this many. */
export const PAGE_FALLBACK_MIN_OUTLETS = 2
/** At most SPORTS_CAP_MAX sports cards in the first SPORTS_CAP_TOP positions. */
export const SPORTS_CAP_TOP = 20
export const SPORTS_CAP_MAX = 3
/** Sports cards never take the first SPORTS_BARRED_TOP positions. */
export const SPORTS_BARRED_TOP = 3
/** Story kinds that are not news events and rank at ROUNDUP_RANK_FACTOR. */
export const DOWNRANKED_KINDS = new Set(['shopping', 'newscast-roundup'])

const HOUR_MS = 3_600_000

export interface StoryMember {
  id: string
  source: string
  title: string
  /** epoch ms */
  publishedAt: number
}

export interface RankInput {
  id: string
  /** Every member id (containment uses all of them). */
  memberIds: string[]
  members: StoryMember[]
  title?: string
  category?: string | null
  /** LLM story kind (news | sports | shopping | newscast-roundup), when classified. */
  kind?: string | null
}

export interface RankStats {
  rankScore: number
  /** Distinct counted outlets. */
  outletCount: number
  /** Newest counted article (epoch ms), NaN when none. */
  newestAt: number
  roundup: boolean
  sports: boolean
}

export type Ranked<T> = T & RankStats

/** Case, straight/curly quotes, punctuation and whitespace folded away. */
export function normalizeHeadline(title: string): string {
  return title
    .toLowerCase()
    .replace(/[‘’‚‛′`´]/g, "'")
    .replace(/[“”„‟″«»]/g, '"')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

const byTimeThenId = (a: StoryMember, b: StoryMember) =>
  a.publishedAt - b.publishedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

/**
 * The article each outlet is counted by: within the breadth window, the
 * earliest article of each normalised headline, then per outlet the newest
 * of those.
 */
export function countedArticles(
  members: StoryMember[],
  anchorMs: number
): Map<string, StoryMember> {
  const floor = anchorMs - BREADTH_WINDOW_HOURS * HOUR_MS
  const firstByHeadline = new Map<string, StoryMember>()
  for (const m of [...members].sort(byTimeThenId)) {
    if (!Number.isFinite(m.publishedAt) || m.publishedAt <= floor) continue
    const key = normalizeHeadline(m.title)
    if (!key || firstByHeadline.has(key)) continue
    firstByHeadline.set(key, m)
  }
  const byOutlet = new Map<string, StoryMember>()
  for (const m of firstByHeadline.values()) {
    const current = byOutlet.get(m.source)
    if (!current || byTimeThenId(current, m) < 0) byOutlet.set(m.source, m)
  }
  return byOutlet
}

/** The rank and the facts the page rules use, for one story at anchorMs. */
export function rankStats(story: RankInput, anchorMs: number): RankStats {
  const counted = countedArticles(story.members, anchorMs)
  let weight = 0
  let newestAt = NaN
  for (const m of counted.values()) {
    // A future-dated article counts as age 0, never as a boost
    const ageHours = Math.max(0, (anchorMs - m.publishedAt) / HOUR_MS)
    weight += Math.pow(0.5, ageHours / RANK_HALF_LIFE_HOURS)
    if (!(m.publishedAt <= newestAt)) newestAt = m.publishedAt
  }
  const kind = story.kind?.trim() || null
  const roundup = kind
    ? DOWNRANKED_KINDS.has(kind)
    : isShoppingRoundupStory(story.members.map((m) => m.title))
  const sports = kind
    ? kind === 'sports'
    : isSportsStory(story.category, story.title ?? story.members[0]?.title ?? '')
  return {
    rankScore: Math.log(1 + weight) * (roundup ? ROUNDUP_RANK_FACTOR : 1),
    outletCount: counted.size,
    newestAt,
    roundup,
    sports,
  }
}

/** Ranks stories best first: rank desc, newest counted article desc, id asc. */
export function rankStories<T extends RankInput>(stories: T[], anchorMs: number): Ranked<T>[] {
  const time = (ms: number) => (Number.isFinite(ms) ? ms : 0)
  return stories
    .map((s) => ({ ...s, ...rankStats(s, anchorMs) }))
    .sort(
      (a, b) =>
        b.rankScore - a.rankScore ||
        time(b.newestAt) - time(a.newestAt) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    )
}

function shareInside(inner: Set<string>, outer: Set<string>): number {
  if (inner.size === 0) return 0
  let shared = 0
  for (const id of inner) if (outer.has(id)) shared++
  return shared / inner.size
}

/**
 * Containment, walking `ranked` best first. Nothing is written; a hidden
 * story keeps its row and reappears if the covering one leaves.
 *  - A story holding at least `ratio` of a SMALLER shown card takes that
 *    card's slot (the highest such card) and the card is hidden: the page
 *    shows the fuller version of an event at the position its best fragment
 *    earned. Any other smaller shown card it covers is hidden too.
 *  - Otherwise a story at least `ratio` inside a shown card is hidden.
 * Rank alone does not keep a superset above its subset: a fragment of fresh
 * articles can outrank a story padded with older ones, hence the swap.
 */
export function dropContainedStories<T extends { memberIds: string[] }>(
  ranked: T[],
  ratio: number = CONTAINMENT_HIDE_RATIO
): T[] {
  const shown: { story: T; members: Set<string> }[] = []
  for (const story of ranked) {
    const own = new Set(story.memberIds)
    if (own.size === 0) continue
    const covered: number[] = []
    shown.forEach((s, i) => {
      if (s.members.size < own.size && shareInside(s.members, own) >= ratio) covered.push(i)
    })
    if (covered.length > 0) {
      shown[covered[0]] = { story, members: own }
      for (const i of covered.slice(1).reverse()) shown.splice(i, 1)
      continue
    }
    if (shown.some(({ members }) => shareInside(own, members) >= ratio)) continue
    shown.push({ story, members: own })
  }
  return shown.map(({ story }) => story)
}

/**
 * The outlet floor: only stories with PAGE_MIN_OUTLETS counted outlets when
 * at least `limit` of them exist; otherwise those plus the best stories with
 * PAGE_FALLBACK_MIN_OUTLETS, up to `limit`, in rank order. Fewer outlets
 * than that never reach the page.
 */
export function applyOutletFloor<T extends { outletCount: number }>(
  stories: T[],
  limit: number
): T[] {
  const strong = stories.filter((s) => s.outletCount >= PAGE_MIN_OUTLETS).length
  let fill = Math.max(0, limit - strong)
  const out: T[] = []
  for (const s of stories) {
    if (out.length >= limit) break
    if (s.outletCount >= PAGE_MIN_OUTLETS) out.push(s)
    else if (s.outletCount >= PAGE_FALLBACK_MIN_OUTLETS && fill > 0) {
      out.push(s)
      fill--
    }
  }
  return out
}

/**
 * Sports placement: never in the first SPORTS_BARRED_TOP positions and at
 * most SPORTS_CAP_MAX in the first SPORTS_CAP_TOP. A sports card that may
 * not take its slot waits for the next slot it may take; the ones left over
 * go below position SPORTS_CAP_TOP, and everything there keeps its rank order.
 */
export function capSportsInTop<T extends { sports: boolean }>(stories: T[]): T[] {
  const top: T[] = []
  const placed = new Set<number>()
  const waiting: number[] = []
  let sports = 0
  const canTakeSport = () => top.length >= SPORTS_BARRED_TOP && sports < SPORTS_CAP_MAX
  for (let i = 0; i < stories.length && top.length < SPORTS_CAP_TOP; i++) {
    const s = stories[i]
    if (s.sports) {
      if (canTakeSport() && waiting.length === 0) {
        top.push(s)
        placed.add(i)
        sports++
      } else {
        waiting.push(i)
      }
    } else {
      top.push(s)
      placed.add(i)
    }
    while (waiting.length > 0 && canTakeSport() && top.length < SPORTS_CAP_TOP) {
      const w = waiting.shift()!
      top.push(stories[w])
      placed.add(w)
      sports++
    }
  }
  return [...top, ...stories.filter((_, i) => !placed.has(i))]
}

/**
 * Rank, then drop stories below PAGE_FALLBACK_MIN_OUTLETS (they never reach
 * the page, so they must not hide or take the slot of a card that can),
 * containment, outlet floor and limit, then the sports cap.
 */
export function selectShownStories<T extends RankInput>(
  stories: T[],
  anchorMs: number,
  limit: number
): Ranked<T>[] {
  const eligible = rankStories(stories, anchorMs).filter(
    (s) => s.outletCount >= PAGE_FALLBACK_MIN_OUTLETS
  )
  return capSportsInTop(applyOutletFloor(dropContainedStories(eligible), limit))
}
