import type { StoryCluster } from '@/types'
import type { JudgeHeadline, JudgePair, MergeJudge } from './mergeJudge'

/**
 * Same-event merge on the MiniLM vectors already stored per article
 * (article_chunks, chunk 0: title + lead). Runs after the TF-IDF seeds and
 * the title merge. Embeddings PROPOSE merges; the LLM judge (mergeJudge)
 * CONFIRMS them; deterministic rules remain only as the fallback.
 *
 * Candidate pairs: centroid cosine >= EMBED_CANDIDATE_FLOOR and publication
 * ranges within EMBED_MAX_GAP_HOURS of each other (the 48h load window is
 * the outer bound). Per candidate, best cosine first:
 *  - cosine >= EMBED_AUTO_MERGE with both clusters at most
 *    EMBED_AUTO_MAX_SIZE articles: merged without a call;
 *  - otherwise the judge decides; a pair it cannot decide (no key, call
 *    failed, ceiling reached) goes to the fallback rule: merge at
 *    FALLBACK_STRONG, or at FALLBACK_ENTITY with MIN_SHARED_ENTITIES shared
 *    entity units (sharedEntities).
 * Accepted pairs merge transitively (union-find), except that two components
 * never join when the judge rejected a pair between them.
 *
 * Passes: judged merge; attach unclustered articles to the frozen centroids
 * (within the gap of the frozen time range): without a call at
 * ATTACH_WITHOUT_JUDGE, judged from EMBED_ATTACH_THRESHOLD, never on the
 * fallback path, and no cluster growing past ATTACH_MAX_GROWTH x; seed
 * new clusters from what is still unclustered by the fallback rule, kept
 * when NEW_CLUSTER_MIN_OUTLETS outlets agree; then one more judged round over
 * the pairs that involve a cluster changed since the first (both rounds share
 * the judge's call ceiling). Changed clusters get the member headline nearest
 * their centroid as title (pickClusterTitle).
 *
 * Articles without a vector keep today's behaviour: they stay where TF-IDF
 * put them and are never attached or seeded. Deterministic for a given set
 * of judge verdicts (input order decides ties).
 */

/** Below this centroid cosine a pair is never a candidate. */
export const EMBED_CANDIDATE_FLOOR = 0.7
/** At or above this cosine two small clusters merge without a judge call... */
export const EMBED_AUTO_MERGE = 0.93
/** ...when neither has more than this many articles. */
export const EMBED_AUTO_MAX_SIZE = 6
/** Fallback rule: merge at this cosine with no other evidence... */
export const FALLBACK_STRONG = 0.86
/** ...or at this cosine with MIN_SHARED_ENTITIES shared entity units. */
export const FALLBACK_ENTITY = 0.75
export const MIN_SHARED_ENTITIES = 2
/** Below this cosine to a cluster centroid an unclustered article is never an attach candidate... */
export const EMBED_ATTACH_THRESHOLD = 0.72
/** ...at or above this it attaches without a judge call (within the time-gap guard). */
export const ATTACH_WITHOUT_JUDGE = 0.86
/** Attach may grow a cluster by at most this multiple of its pre-attach size. */
export const ATTACH_MAX_GROWTH = 1
/** Most hours allowed between two clusters' publication ranges (or an article and a range). */
export const EMBED_MAX_GAP_HOURS = 18
/** A token is distinctive when at most this share of the window's headlines carry it... */
export const DISTINCTIVE_TOKEN_MAX_DF_SHARE = 0.02
/** ...but never fewer than this many headlines (small windows). */
export const DISTINCTIVE_TOKEN_MIN_DF_CAP = 10
/** A token is core to a cluster when at least this share of its headlines carry it. */
export const CORE_TOKEN_SHARE = 1 / 3
/** Two tokens are one entity unit when adjacent in at least this share of their headlines. */
export const ENTITY_ADJACENCY_SHARE = 0.5
/** Distinct outlets an unclustered group needs to become a new cluster. */
export const NEW_CLUSTER_MIN_OUTLETS = 2

const HOUR_MS = 3_600_000

const STOPWORDS = new Set(
  (
    'the a an of and or to in on for with at by from as is are was were be been being it its this ' +
    'that these those after before over under into amid says said say new news live update updates ' +
    'how what why who when where will would could should can may might than then more most not ' +
    'about against between during while just also first last week day today year years his her ' +
    'their our your has have had out off up down all any some one two three via watch video ' +
    // generic headline words that two unrelated stories share by chance
    'big win wins won loss lose back days does top best plus deal deals report reports ' +
    'picks odds predictions preview recap highlights score scores ' +
    'monday tuesday wednesday thursday friday saturday sunday tonight weekend'
  ).split(/\s+/)
)

/**
 * Countries, regions and demonyms are topics, not events: two stories that
 * share only "Russia" and "Ukraine" (a refinery strike and an overnight
 * drone tally) are different events. These never count as title evidence.
 */
export const GEOGRAPHY_TOKENS = new Set(
  (
    'afghanistan afghan africa african america american americans arab arabia asia asian ' +
    'australia australian beijing brazil britain british canada canadian china chinese cuba ' +
    'egypt egyptian europe european france french gaza german germany greece greek india indian ' +
    'iran iranian iraq iraqi ireland irish israel israeli italy italian japan japanese jordan ' +
    'kenya korea korean kyiv lebanon lebanese mexico mexican moscow nigeria pakistan pakistani ' +
    'palestine palestinian philippines poland polish qatar russia russian saudi saudis spain ' +
    'spanish sudan swiss switzerland syria syrian taiwan taiwanese tehran turkey turkish ukraine ' +
    'ukrainian venezuela washington yemen'
  ).split(/\s+/)
)

/** Headline tokens used as title evidence: folded, no stopwords, at least 3 chars. */
export function headlineTokens(headline: string): Set<string> {
  const folded = headline
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/'s\b/g, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
  return new Set(folded.split(/\s+/).filter((t) => t.length >= 3 && !STOPWORDS.has(t)))
}

/** Parses pgvector's text form ("[0.1,0.2,...]"); null when malformed. */
export function parseVectorText(text: unknown, dim?: number): Float32Array | null {
  if (typeof text !== 'string') return null
  const trimmed = text.trim()
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return null
  const inner = trimmed.slice(1, -1)
  if (!inner.trim()) return null
  const parts = inner.split(',')
  if (dim !== undefined && parts.length !== dim) return null
  const out = new Float32Array(parts.length)
  for (let i = 0; i < parts.length; i++) {
    // Number('') is 0, so an empty field must be rejected explicitly
    const v = parts[i].trim() ? Number(parts[i]) : NaN
    if (!Number.isFinite(v)) return null
    out[i] = v
  }
  return out.length > 0 ? out : null
}

/** headlineTokens in headline order (repeats dropped), for adjacency. */
export function headlineTokenList(headline: string): string[] {
  const set = headlineTokens(headline)
  const folded = headline
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/'s\b/g, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
  const out: string[] = []
  for (const t of folded.split(/\s+/)) if (set.has(t) && !out.includes(t)) out.push(t)
  return out
}

export interface EmbeddingMergeInputs {
  vectorOf: (id: string) => Float32Array | null | undefined
  publishedAtOf: (id: string) => number
  headlineOf: (id: string) => string
  outletOf: (id: string) => string | undefined
}

export interface EmbeddingMergeOptions {
  /** The LLM judge; null or absent means the fallback rule decides every pair. */
  judge?: MergeJudge | null
  attachThreshold?: number
  maxGapHours?: number
  /** Window document frequency per token; computed from articleOrder when absent. */
  tokenDf?: Map<string, number>
  /** Window size the df was measured on (with tokenDf). */
  windowSize?: number
}

export type MergeReason = 'auto' | 'judge' | 'fallback'

export interface MergeLogEntry {
  kind: 'merge' | 'attach' | 'seed'
  /** Title of the resulting cluster at the time of the entry. */
  title: string
  /** merge: the two member lists joined; attach/seed: the ids added. */
  ids: string[][]
  cosine?: number
  reason?: MergeReason
  /** Fallback merges on entity evidence: the shared entity units. */
  evidence?: string[]
}

export interface EmbeddingMergeStats {
  merges: number
  attached: number
  seeded: number
  /** Input clusters that had no member vector and were passed through. */
  withoutVectors: number
  /** Candidate pairs by route. */
  candidates: number
  auto: number
  judgeConfirmed: number
  judgeRejected: number
  fallbackAccepted: number
  fallbackRejected: number
  /** Attach routes: no-call attaches, judged ones, undecided (not attached), cut by the growth cap. */
  attachStrong: number
  attachJudgeConfirmed: number
  attachJudgeRejected: number
  attachFallbackSkipped: number
  attachCapped: number
}

interface Group {
  title: string
  ids: string[]
  sum: Float64Array | null
  norm: number
  minAt: number
  maxAt: number
  /** token -> number of distinct member headlines carrying it */
  tokens: Map<string, number>
  /** distinct member headlines (lowercased) -> their ordered tokens */
  headlines: Map<string, string[]>
  alive: boolean
  /** merged, seeded: retitled at the end and re-judged in round two */
  changed: boolean
}

function dot(a: Float64Array, b: Float64Array | Float32Array): number {
  let s = 0
  for (let i = 0; i < a.length; i++) s += a[i] * b[i]
  return s
}

function cosineOf(a: Group, b: Group): number {
  if (!a.sum || !b.sum || a.norm === 0 || b.norm === 0 || a.sum.length !== b.sum.length) return -1
  return dot(a.sum, b.sum) / (a.norm * b.norm)
}

/** Milliseconds between two time ranges (0 when they overlap); unknown times never block. */
function rangeGapMs(aMin: number, aMax: number, bMin: number, bMax: number): number {
  if (![aMin, aMax, bMin, bMax].every(Number.isFinite)) return 0
  return Math.max(0, Math.max(aMin, bMin) - Math.min(aMax, bMax))
}

/** Headlines that make a poor card title when any alternative exists. */
const WEAK_TITLE = /^\s*(on this day|watch|live|video)\b|\b(live updates?|live blog)\b|^\s*[^:]{0,20}\blive\s*:|\?\s*$/i

/**
 * The title of a changed cluster: the member headline nearest its centroid,
 * skipping "On This Day", WATCH/live/video and question headlines when any
 * other member qualifies. Ties go to the earlier member. `fallback` when no
 * member has a vector.
 */
export function pickClusterTitle(
  ids: string[],
  vectorOf: (id: string) => Float32Array | null | undefined,
  headlineOf: (id: string) => string,
  fallback: string
): string {
  let sum: Float64Array | null = null
  for (const id of ids) {
    const v = vectorOf(id)
    if (!v) continue
    if (!sum) sum = new Float64Array(v.length)
    if (v.length === sum.length) for (let i = 0; i < v.length; i++) sum[i] += v[i]
  }
  if (!sum) return fallback
  const norm = Math.sqrt(dot(sum, sum)) || 1
  const scored = ids
    .map((id) => {
      const v = vectorOf(id)
      const title = (headlineOf(id) ?? '').trim()
      if (!v || !title || v.length !== sum!.length) return null
      const vn = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1
      return { title, score: dot(sum!, v) / (norm * vn), weak: WEAK_TITLE.test(title) }
    })
    .filter((x): x is { title: string; score: number; weak: boolean } => !!x)
  const pool = scored.some((x) => !x.weak) ? scored.filter((x) => !x.weak) : scored
  let best = pool[0]
  for (const x of pool) if (x.score > best.score) best = x
  return best?.title ?? fallback
}

/**
 * Merges same-event clusters, attaches and seeds unclustered articles (see
 * module doc). `articleOrder` lists every candidate article id of the
 * window, newest first; it also defines the token document frequencies.
 */
export async function mergeClustersByEmbedding(
  clusters: StoryCluster[],
  articleOrder: string[],
  inputs: EmbeddingMergeInputs,
  options: EmbeddingMergeOptions = {}
): Promise<{ clusters: StoryCluster[]; stats: EmbeddingMergeStats; log: MergeLogEntry[] }> {
  const judge = options.judge ?? null
  const attachThreshold = options.attachThreshold ?? EMBED_ATTACH_THRESHOLD
  const gapMs = (options.maxGapHours ?? EMBED_MAX_GAP_HOURS) * HOUR_MS
  const stats: EmbeddingMergeStats = {
    merges: 0,
    attached: 0,
    seeded: 0,
    withoutVectors: 0,
    candidates: 0,
    auto: 0,
    judgeConfirmed: 0,
    judgeRejected: 0,
    fallbackAccepted: 0,
    fallbackRejected: 0,
    attachStrong: 0,
    attachJudgeConfirmed: 0,
    attachJudgeRejected: 0,
    attachFallbackSkipped: 0,
    attachCapped: 0,
  }
  const log: MergeLogEntry[] = []
  const { vectorOf, publishedAtOf, headlineOf, outletOf } = inputs
  const order = [...new Set(articleOrder)]

  // ---- title-token document frequency over the window ----
  let df = options.tokenDf
  let windowSize = options.windowSize ?? order.length
  if (!df) {
    const counted = new Map<string, number>()
    for (const id of order) {
      for (const t of headlineTokens(headlineOf(id) ?? '')) counted.set(t, (counted.get(t) || 0) + 1)
    }
    df = counted
    windowSize = order.length
  }
  const dfMap = df
  const maxDf = Math.max(DISTINCTIVE_TOKEN_MIN_DF_CAP, DISTINCTIVE_TOKEN_MAX_DF_SHARE * windowSize)
  const distinctive = (t: string) => !GEOGRAPHY_TOKENS.has(t) && (dfMap.get(t) ?? 1) <= maxDf

  const coreTokens = (g: Group) => {
    const need = Math.max(1, Math.ceil(CORE_TOKEN_SHARE * g.headlines.size))
    const out: string[] = []
    for (const [t, n] of g.tokens) if (n >= need && distinctive(t)) out.push(t)
    return out
  }

  /**
   * Shared distinctive core tokens, grouped into entity units: two tokens
   * adjacent in at least ENTITY_ADJACENCY_SHARE of the (both clusters')
   * headlines carrying them are one unit, so "jensen huang" is one piece of
   * evidence, not two. Returns the units, sorted.
   */
  const sharedEntities = (a: Group, b: Group): string[] => {
    const bCore = new Set(coreTokens(b))
    const shared = coreTokens(a).filter((t) => bCore.has(t)).sort()
    if (shared.length === 0) return []
    const lists = [...a.headlines.values(), ...b.headlines.values()]
    const parent = new Map(shared.map((t) => [t, t]))
    const find = (t: string): string => (parent.get(t) === t ? t : find(parent.get(t)!))
    for (let i = 0; i < shared.length; i++) {
      for (let j = i + 1; j < shared.length; j++) {
        const [x, y] = [shared[i], shared[j]]
        let withX = 0
        let withY = 0
        let adjacent = 0
        for (const list of lists) {
          const ix = list.indexOf(x)
          const iy = list.indexOf(y)
          if (ix >= 0) withX++
          if (iy >= 0) withY++
          if (ix >= 0 && iy >= 0 && Math.abs(ix - iy) === 1) adjacent++
        }
        if (adjacent > 0 && adjacent >= ENTITY_ADJACENCY_SHARE * Math.min(withX, withY)) {
          parent.set(find(y), find(x))
        }
      }
    }
    const units = new Map<string, string[]>()
    for (const t of shared) {
      const root = find(t)
      units.set(root, [...(units.get(root) ?? []), t])
    }
    return [...units.values()].map((u) => u.join(' ')).sort()
  }

  /** The deterministic fallback: strong cosine, or entity evidence at FALLBACK_ENTITY. */
  const fallbackAllows = (a: Group, b: Group, s: number): string[] | null => {
    if (s >= FALLBACK_STRONG) return []
    if (s < FALLBACK_ENTITY) return null
    const units = sharedEntities(a, b)
    return units.length >= MIN_SHARED_ENTITIES ? units : null
  }

  function addArticle(g: Group, id: string) {
    g.ids.push(id)
    const v = vectorOf(id)
    if (v) {
      if (!g.sum) g.sum = new Float64Array(v.length)
      if (v.length === g.sum.length) {
        for (let i = 0; i < v.length; i++) g.sum[i] += v[i]
        g.norm = Math.sqrt(dot(g.sum, g.sum))
      }
    }
    const at = publishedAtOf(id)
    if (Number.isFinite(at)) {
      g.minAt = Math.min(g.minAt, at)
      g.maxAt = Math.max(g.maxAt, at)
    }
    // Token counts per distinct headline, so reprints cannot make a token core
    const title = headlineOf(id) ?? ''
    const key = title.trim().toLowerCase()
    if (key && !g.headlines.has(key)) {
      const list = headlineTokenList(title)
      g.headlines.set(key, list)
      for (const t of list) g.tokens.set(t, (g.tokens.get(t) || 0) + 1)
    }
  }
  const newGroup = (title: string, ids: string[]): Group => {
    const g: Group = {
      title,
      ids: [],
      sum: null,
      norm: 0,
      minAt: Infinity,
      maxAt: -Infinity,
      tokens: new Map(),
      headlines: new Map(),
      alive: true,
      changed: false,
    }
    for (const id of ids) addArticle(g, id)
    return g
  }
  function absorb(a: Group, b: Group) {
    if (b.ids.length > a.ids.length) a.title = b.title
    b.alive = false
    for (const id of b.ids) addArticle(a, id)
    a.changed = true
  }

  /** Up to JUDGE_HEADLINES distinct headlines nearest the centroid, with outlet and date. */
  const judgeSide = (g: Group): JudgeHeadline[] => {
    const seen = new Set<string>()
    return g.ids
      .map((id) => {
        const v = vectorOf(id)
        const s = v && g.sum && g.norm > 0 ? dot(g.sum, v) / g.norm : -1
        return { id, s }
      })
      .sort((x, y) => y.s - x.s || (x.id < y.id ? -1 : 1))
      .filter(({ id }) => {
        const key = (headlineOf(id) ?? '').trim().toLowerCase()
        if (!key || seen.has(key)) return false
        seen.add(key)
        return true
      })
      .slice(0, 4)
      .map(({ id }) => {
        const at = publishedAtOf(id)
        return {
          title: (headlineOf(id) ?? '').trim(),
          outlet: outletOf(id) ?? 'unknown',
          date: Number.isFinite(at) ? new Date(at).toISOString().slice(0, 10) : 'unknown',
        }
      })
  }

  const groups: Group[] = clusters.map((c) => {
    const g = newGroup(c.clusterTitle, c.articleIds)
    if (!g.sum) stats.withoutVectors++
    return g
  })

  // Pairs the judge rejected, by one member article of each side: groups only
  // grow, so a later group holding both representatives holds both sides,
  // and no round may join them or ask about them again.
  const rejectedReps: [string, string][] = []
  const rejectedBetween = (a: Group, b: Group) => {
    if (rejectedReps.length === 0) return false
    const sa = new Set(a.ids)
    const sb = new Set(b.ids)
    return rejectedReps.some(([x, y]) => (sa.has(x) && sb.has(y)) || (sa.has(y) && sb.has(x)))
  }

  /**
   * One judged round over the live clusters' candidate pairs that `consider`
   * admits: route every pair (auto / judge / fallback), then merge accepted
   * pairs transitively unless the judge rejected a pair between the two
   * components.
   */
  async function judgedRound(consider: (a: Group, b: Group) => boolean) {
    const live = groups.filter((g) => g.alive && g.sum && g.norm > 0)
    type Cand = { i: number; j: number; s: number }
    const cands: Cand[] = []
    for (let i = 0; i < live.length; i++) {
      for (let j = i + 1; j < live.length; j++) {
        const a = live[i]
        const b = live[j]
        if (rangeGapMs(a.minAt, a.maxAt, b.minAt, b.maxAt) > gapMs) continue
        if (!consider(a, b)) continue
        const s = cosineOf(a, b)
        if (s >= EMBED_CANDIDATE_FLOOR && rejectedBetween(a, b)) continue
        if (s >= EMBED_CANDIDATE_FLOOR) cands.push({ i, j, s })
      }
    }
    cands.sort((x, y) => y.s - x.s || x.i - y.i || x.j - y.j)
    stats.candidates += cands.length

    const accepted: { c: Cand; reason: MergeReason; evidence: string[] }[] = []
    const rejectedByJudge = new Set<string>()
    const toJudge: Cand[] = []
    for (const c of cands) {
      const a = live[c.i]
      const b = live[c.j]
      if (c.s >= EMBED_AUTO_MERGE && a.ids.length <= EMBED_AUTO_MAX_SIZE && b.ids.length <= EMBED_AUTO_MAX_SIZE) {
        accepted.push({ c, reason: 'auto', evidence: [] })
        stats.auto++
      } else {
        toJudge.push(c)
      }
    }
    const pairs: JudgePair[] = toJudge.map((c) => ({ a: judgeSide(live[c.i]), b: judgeSide(live[c.j]) }))
    const verdicts = judge ? await judge.decide(pairs) : pairs.map(() => undefined)
    toJudge.forEach((c, k) => {
      const verdict = verdicts[k]
      if (verdict === true) {
        accepted.push({ c, reason: 'judge', evidence: [] })
        stats.judgeConfirmed++
      } else if (verdict === false) {
        rejectedByJudge.add(`${c.i}|${c.j}`)
        rejectedReps.push([live[c.i].ids[0], live[c.j].ids[0]])
        stats.judgeRejected++
      } else {
        const evidence = fallbackAllows(live[c.i], live[c.j], c.s)
        if (evidence) {
          accepted.push({ c, reason: 'fallback', evidence })
          stats.fallbackAccepted++
        } else {
          stats.fallbackRejected++
        }
      }
    })
    accepted.sort((x, y) => y.c.s - x.c.s || x.c.i - y.c.i || x.c.j - y.c.j)

    // Union-find over the live clusters, blocked by explicit judge rejections
    const root = live.map((_, i) => i)
    const members = live.map((_, i) => [i])
    const find = (i: number): number => (root[i] === i ? i : (root[i] = find(root[i])))
    for (const { c, reason, evidence } of accepted) {
      const ri = find(c.i)
      const rj = find(c.j)
      if (ri === rj) continue
      const blocked =
        members[ri].some((x) =>
          members[rj].some((y) => rejectedByJudge.has(x < y ? `${x}|${y}` : `${y}|${x}`))
        ) || rejectedBetween(live[ri], live[rj])
      if (blocked) continue
      const [keep, gone] = ri < rj ? [ri, rj] : [rj, ri]
      const a = live[keep]
      const b = live[gone]
      const before = [[...a.ids], [...b.ids]]
      absorb(a, b)
      root[gone] = keep
      members[keep].push(...members[gone])
      stats.merges++
      log.push({
        kind: 'merge',
        title: a.title,
        ids: before,
        cosine: Math.round(c.s * 1000) / 1000,
        reason,
        ...(evidence.length ? { evidence } : {}),
      })
    }
  }

  // ---- round one: the TF-IDF clusters ----
  await judgedRound(() => true)

  // ---- attach unclustered articles to frozen centroids ----
  // Each article's best centroid (within the gap) decides: at
  // ATTACH_WITHOUT_JUDGE it attaches with no call; in [attachThreshold,
  // ATTACH_WITHOUT_JUDGE) the judge is asked (article headline vs the
  // cluster's judged headlines; same ceiling and cache, after round one's
  // cluster pairs); undecided pairs do not attach. Then, best cosine first,
  // no cluster gains more than ATTACH_MAX_GROWTH x its pre-attach size.
  const clustered = new Set<string>()
  for (const g of groups) if (g.alive) for (const id of g.ids) clustered.add(id)
  const targets = groups.filter((g) => g.alive && g.sum && g.norm > 0)
  const frozen = targets.map((g) => ({
    sum: Float64Array.from(g.sum!),
    norm: g.norm,
    minAt: g.minAt,
    maxAt: g.maxAt,
    size: g.ids.length,
  }))
  type AttachCand = { id: string; t: number; s: number }
  const strong: AttachCand[] = []
  const ask: AttachCand[] = []
  for (const id of order) {
    if (clustered.has(id)) continue
    const v = vectorOf(id)
    if (!v) continue
    let vNorm = 0
    for (let k = 0; k < v.length; k++) vNorm += v[k] * v[k]
    vNorm = Math.sqrt(vNorm)
    if (vNorm === 0) continue
    const at = publishedAtOf(id)
    let bestIdx = -1
    let best = attachThreshold
    for (let i = 0; i < frozen.length; i++) {
      const f = frozen[i]
      if (f.sum.length !== v.length) continue
      if (rangeGapMs(f.minAt, f.maxAt, at, at) > gapMs) continue
      const s = dot(f.sum, v) / (f.norm * vNorm)
      if (s < best || (s === best && bestIdx >= 0)) continue
      best = s
      bestIdx = i
    }
    if (bestIdx < 0) continue
    if (best >= ATTACH_WITHOUT_JUDGE) strong.push({ id, t: bestIdx, s: best })
    else ask.push({ id, t: bestIdx, s: best })
  }
  ask.sort((x, y) => y.s - x.s || (x.id < y.id ? -1 : 1))
  const articleSide = (id: string): JudgeHeadline[] => {
    const at = publishedAtOf(id)
    return [
      {
        title: (headlineOf(id) ?? '').trim(),
        outlet: outletOf(id) ?? 'unknown',
        date: Number.isFinite(at) ? new Date(at).toISOString().slice(0, 10) : 'unknown',
      },
    ]
  }
  const attachVerdicts = judge
    ? await judge.decide(ask.map((c) => ({ a: articleSide(c.id), b: judgeSide(targets[c.t]) })))
    : ask.map(() => undefined)
  const confirmed: AttachCand[] = []
  ask.forEach((c, k) => {
    if (attachVerdicts[k] === true) {
      confirmed.push(c)
      stats.attachJudgeConfirmed++
    } else if (attachVerdicts[k] === false) {
      stats.attachJudgeRejected++
    } else {
      stats.attachFallbackSkipped++
    }
  })
  stats.attachStrong = strong.length
  const gained = new Map<number, number>()
  const attachedTo = new Map<Group, string[]>()
  const attachedIds = new Set<string>()
  for (const c of [...strong, ...confirmed].sort((x, y) => y.s - x.s || (x.id < y.id ? -1 : 1))) {
    const cap = Math.floor(ATTACH_MAX_GROWTH * frozen[c.t].size)
    if ((gained.get(c.t) ?? 0) >= cap) {
      stats.attachCapped++
      continue
    }
    gained.set(c.t, (gained.get(c.t) ?? 0) + 1)
    const g = targets[c.t]
    addArticle(g, c.id)
    clustered.add(c.id)
    attachedIds.add(c.id)
    attachedTo.set(g, [...(attachedTo.get(g) ?? []), c.id])
    stats.attached++
  }
  for (const c of confirmed) {
    if (!attachedIds.has(c.id)) continue
    log.push({
      kind: 'attach',
      title: targets[c.t].title,
      ids: [[c.id], [targets[c.t].ids[0]]],
      cosine: Math.round(c.s * 1000) / 1000,
      reason: 'judge',
    })
  }
  for (const [g, ids] of attachedTo) log.push({ kind: 'attach', title: g.title, ids: [ids] })
  // Everything not attached may still seed a new cluster
  const leftovers = order.filter((id) => !clustered.has(id) && vectorOf(id))

  // ---- seed new clusters from what is still unclustered (fallback rule) ----
  const seeds: Group[] = []
  for (const id of leftovers) {
    const single = newGroup(headlineOf(id) ?? id, [id])
    let bestIdx = -1
    let best = -Infinity
    for (let i = 0; i < seeds.length; i++) {
      const seed = seeds[i]
      if (rangeGapMs(seed.minAt, seed.maxAt, single.minAt, single.maxAt) > gapMs) continue
      const s = cosineOf(seed, single)
      if (s < FALLBACK_ENTITY || s <= best) continue
      if (!fallbackAllows(seed, single, s)) continue
      best = s
      bestIdx = i
    }
    if (bestIdx >= 0) addArticle(seeds[bestIdx], id)
    else seeds.push(single)
  }
  for (const seed of seeds) {
    if (seed.ids.length < 2) continue
    const outlets = new Set(seed.ids.map(outletOf).filter(Boolean))
    if (outlets.size < NEW_CLUSTER_MIN_OUTLETS) continue
    seed.changed = true
    groups.push(seed)
    stats.seeded++
    log.push({ kind: 'seed', title: seed.title, ids: [[...seed.ids]] })
  }

  // ---- round two: only pairs involving a cluster changed since round one ----
  await judgedRound((a, b) => a.changed || b.changed)

  return {
    clusters: groups
      .filter((g) => g.alive)
      .map((g) => ({
        clusterTitle: g.changed ? pickClusterTitle(g.ids, vectorOf, headlineOf, g.title) : g.title,
        articleIds: g.ids,
      })),
    stats,
    log,
  }
}
