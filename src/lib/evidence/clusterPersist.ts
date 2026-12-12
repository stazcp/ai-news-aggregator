import { Article, StoryCluster } from '@/types'
import { getSql } from './db'
import { contentHash, stripUnstorable } from './persist'
import { categoryVoters } from '../clustering/categoryVoters'

export interface ClusterPersistResult {
  storiesCreated: number
  storiesUpdated: number
  membersAdded: number
  clustersSkipped: number
  /** Older stories whose members this run copied into a winner (planStoryFolds); 0 on a re-run. */
  storiesFolded: number
  /** Member rows those folds added to winners. */
  membersFolded: number
  /** Ids of every story touched this run (created or updated), best-scored first. */
  storyIds: string[]
  /** Ids of the stories created this run. */
  createdIds: string[]
}

/** Existing stories older than this are never candidates for identity reuse. */
const CONTINUITY_WINDOW_DAYS = 7
/** Minimum |intersection| / |smaller member set| to reuse an existing story id. */
const MIN_OVERLAP = 0.5
/**
 * ...and at least this many shared articles: with 2-member stories the ratio
 * alone let one shared article hand a story's id (and its title, while its
 * old summary still counted as coverage) to an unrelated cluster.
 */
export const MIN_SHARED_ARTICLES = 2
/** Clusters need this many DB-backed members to be worth persisting. */
const MIN_MEMBERS = 2

export interface IncomingCluster {
  index: number
  memberIds: string[]
}

export interface ExistingStory {
  id: string
  memberIds: string[]
}

/** Numeric-aware compare so 'st-9' sorts before 'st-10' (older story wins ties). */
function compareStoryIds(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true })
}

/**
 * Deterministic greedy matching of incoming clusters to existing stories.
 * A pair qualifies when its overlap (|intersection| / |smaller member set|)
 * is at least MIN_OVERLAP and they share at least MIN_SHARED_ARTICLES. Qualifying pairs are ranked by ABSOLUTE shared
 * member count first, then Jaccard, then oldest story id, then incoming
 * order — ranking by the containment ratio alone would let a tiny fragment
 * fully contained in a story score 1.0 and hijack its id away from the
 * story's true continuation. Each story / incoming cluster is used at most
 * once.
 */
export function matchClustersToStories(
  incoming: IncomingCluster[],
  existing: ExistingStory[]
): Map<number, string> {
  const pairs: { index: number; storyId: string; shared: number; jaccard: number }[] = []
  for (const cluster of incoming) {
    const members = new Set(cluster.memberIds)
    if (members.size === 0) continue
    for (const story of existing) {
      if (story.memberIds.length === 0) continue
      let shared = 0
      for (const id of story.memberIds) if (members.has(id)) shared++
      const overlap = shared / Math.min(members.size, story.memberIds.length)
      if (overlap >= MIN_OVERLAP && shared >= MIN_SHARED_ARTICLES) {
        const union = members.size + story.memberIds.length - shared
        pairs.push({ index: cluster.index, storyId: story.id, shared, jaccard: shared / union })
      }
    }
  }
  pairs.sort(
    (a, b) =>
      b.shared - a.shared ||
      b.jaccard - a.jaccard ||
      compareStoryIds(a.storyId, b.storyId) ||
      a.index - b.index
  )
  const assigned = new Map<number, string>()
  const usedStories = new Set<string>()
  for (const pair of pairs) {
    if (assigned.has(pair.index) || usedStories.has(pair.storyId)) continue
    assigned.set(pair.index, pair.storyId)
    usedStories.add(pair.storyId)
  }
  return assigned
}

/** Only stories seen within this many hours (the homepage window) are folded. */
export const FOLD_WINDOW_HOURS = 48
/**
 * A story folds into this run's winner only when at least this share of its
 * members already sit in the winner after the run: the same test the
 * homepage uses to hide it (storyRanking CONTAINMENT_HIDE_RATIO), so a fold
 * only ever carries over the remainder of a story the page already treats
 * as a repeat.
 */
export const FOLD_MIN_CONTAINMENT = 0.5

export interface StoryFold {
  winnerId: string
  loserId: string
}

/**
 * Older stories that this run's clustering shows are the same event as a
 * story it continued. Pairs (winner, loser) where:
 *  - the winner is the story an incoming cluster was matched to;
 *  - the loser was matched to no incoming cluster this run (so it is not a
 *    live, separately continuing story), was seen within FOLD_WINDOW_HOURS,
 *    overlaps the incoming cluster by MIN_OVERLAP of the smaller set and
 *    MIN_SHARED_ARTICLES (the matcher's own test), and is at least FOLD_MIN_CONTAINMENT inside the
 *    winner's member set after this run.
 * Each loser folds into at most one winner: most members shared with the
 * incoming cluster first, then the older winner id. Deterministic, so a
 * re-run of the same snapshot plans the same folds.
 */
export function planStoryFolds(
  incoming: IncomingCluster[],
  existing: (ExistingStory & { lastSeenAt?: number })[],
  assigned: Map<number, string>,
  nowMs: number
): StoryFold[] {
  const winners = new Set(assigned.values())
  const membersById = new Map(existing.map((s) => [s.id, s.memberIds]))
  const pairs: { winnerId: string; loserId: string; shared: number }[] = []
  for (const cluster of incoming) {
    const winnerId = assigned.get(cluster.index)
    if (!winnerId) continue
    const own = new Set(cluster.memberIds)
    if (own.size === 0) continue
    const winnerAfter = new Set([...(membersById.get(winnerId) || []), ...own])
    for (const story of existing) {
      if (story.id === winnerId || winners.has(story.id) || story.memberIds.length === 0) continue
      if (
        story.lastSeenAt === undefined ||
        !Number.isFinite(story.lastSeenAt) ||
        nowMs - story.lastSeenAt > FOLD_WINDOW_HOURS * 3_600_000
      ) {
        continue
      }
      let shared = 0
      let inWinner = 0
      for (const id of story.memberIds) {
        if (own.has(id)) shared++
        if (winnerAfter.has(id)) inWinner++
      }
      if (shared < MIN_SHARED_ARTICLES) continue
      if (shared / Math.min(own.size, story.memberIds.length) < MIN_OVERLAP) continue
      if (inWinner / story.memberIds.length < FOLD_MIN_CONTAINMENT) continue
      pairs.push({ winnerId, loserId: story.id, shared })
    }
  }
  pairs.sort(
    (a, b) =>
      b.shared - a.shared ||
      compareStoryIds(a.winnerId, b.winnerId) ||
      compareStoryIds(a.loserId, b.loserId)
  )
  const folded = new Set<string>()
  const folds: StoryFold[] = []
  for (const pair of pairs) {
    if (folded.has(pair.loserId)) continue
    folded.add(pair.loserId)
    folds.push({ winnerId: pair.winnerId, loserId: pair.loserId })
  }
  return folds.sort(
    (a, b) => compareStoryIds(a.winnerId, b.winnerId) || compareStoryIds(a.loserId, b.loserId)
  )
}

/** Cosine to the winner's centroid a loser member needs to be copied by a fold. */
export const FOLD_VET_THRESHOLD = 0.72

/**
 * The loser members a fold may copy: not already in the winner, with a stored
 * vector at FOLD_VET_THRESHOLD or more to the winner's centroid (the mean of
 * the winner's member vectors). Members the current clustering never vetted
 * (a newscast roundup in an earthquake card) stay out; members without a
 * vector are never copied. Sorted, so the plan is deterministic.
 */
export function vetFoldMembers(
  winnerMemberIds: Iterable<string>,
  loserMemberIds: string[],
  vectorOf: (id: string) => Float32Array | null | undefined
): string[] {
  const winner = new Set(winnerMemberIds)
  let sum: Float64Array | null = null
  for (const id of winner) {
    const v = vectorOf(id)
    if (!v) continue
    if (!sum) sum = new Float64Array(v.length)
    if (v.length !== sum.length) continue
    for (let i = 0; i < v.length; i++) sum[i] += v[i]
  }
  if (!sum) return []
  const centroid = sum
  const norm = Math.sqrt(centroid.reduce((s, x) => s + x * x, 0))
  if (norm === 0) return []
  return [...new Set(loserMemberIds)]
    .filter((id) => {
      if (winner.has(id)) return false
      const v = vectorOf(id)
      if (!v || v.length !== centroid.length) return false
      let d = 0
      let vn = 0
      for (let i = 0; i < v.length; i++) {
        d += centroid[i] * v[i]
        vn += v[i] * v[i]
      }
      return vn > 0 && d / (norm * Math.sqrt(vn)) >= FOLD_VET_THRESHOLD
    })
    .sort()
}

/** SQLSTATE classes/codes worth one retry: connection loss, shutdown, serialization. */
const TRANSIENT_SQLSTATES = /^(08|57P0[123]|53300|40001|40P01)/

/**
 * A failure worth one retry: no SQLSTATE at all (network / HTTP transport,
 * fetch failed, timeout) or a transient SQLSTATE. Constraint violations,
 * syntax errors and the like are not retried.
 */
export function isTransientDbError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  if (typeof code === 'string' && code.length === 5) return TRANSIENT_SQLSTATES.test(code)
  return true
}

/**
 * Runs an IDEMPOTENT statement, retrying once after a transient failure.
 * Only statements whose repeat is harmless go through here (reads, the
 * metadata UPDATE, ON CONFLICT DO NOTHING inserts); the new-story INSERT is
 * not, because a retry after a lost reply would create a second story.
 */
export async function withRetry<T>(run: () => Promise<T>, delayMs = 1000): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (!isTransientDbError(error)) throw error
    await new Promise((r) => setTimeout(r, delayMs))
    return run()
  }
}

/** Most common category across a cluster's members; alphabetical on ties. */
export function dominantCategory(categories: (string | undefined | null)[]): string | null {
  const counts = new Map<string, number>()
  for (const c of categories) {
    if (c) counts.set(c, (counts.get(c) || 0) + 1)
  }
  let best: string | null = null
  for (const [category, count] of counts) {
    if (best === null || count > counts.get(best)! || (count === counts.get(best)! && category < best)) {
      best = category
    }
  }
  return best
}

/** A story's category: the dominant category of its category voters (see categoryVoters). */
export function storyCategory(members: (Article | undefined)[]): string | null {
  return dominantCategory(categoryVoters(members).map((a) => a.category))
}

/**
 * Persists an in-memory clustering snapshot with stable story identity:
 * incoming clusters that substantially overlap a recently seen story reuse its
 * id (metadata refreshed, new members appended); the rest become new stories.
 * Idempotent — re-running the same snapshot updates in place, never duplicates.
 */
export async function persistClusters(
  clusters: StoryCluster[],
  articles: Article[],
  options: {
    /** Stored vector per DB article id, for fold vetting; without it folds copy nothing. */
    vectorOf?: (id: string) => Float32Array | null | undefined
    /** Delay before the one retry of a transient failure (tests pass 0). */
    retryDelayMs?: number
  } = {}
): Promise<ClusterPersistResult> {
  const retryDelay = options.retryDelayMs ?? 1000
  const retry = <T>(run: () => Promise<T>) => withRetry(run, retryDelay)
  const sql = getSql()
  const result: ClusterPersistResult = {
    storiesCreated: 0,
    storiesUpdated: 0,
    membersAdded: 0,
    clustersSkipped: 0,
    storiesFolded: 0,
    membersFolded: 0,
    storyIds: [],
    createdIds: [],
  }
  if (clusters.length === 0) return result

  // Defensive sweep: memberless stories are invisible to the continuity JOIN
  // and would otherwise sit in top-story reads forever (pre-atomic-insert
  // crashes could create them; nothing legitimate ever has zero members).
  await retry(() => sql`
    DELETE FROM story_clusters sc
    WHERE NOT EXISTS (SELECT 1 FROM cluster_articles ca WHERE ca.cluster_id = sc.id)
      AND sc.first_seen_at < now() - interval '1 hour'
  `)

  // Map in-memory article ids to DB ids via content_hash (sha256 of the URL),
  // so the snapshot's provenance is independent of how articles were loaded.
  const hashById = new Map<string, string>()
  for (const a of articles) {
    if (a.url) hashById.set(a.id, contentHash(a))
  }
  const hashes = [...new Set(hashById.values())]
  const dbRows = await retry(() => sql`
    SELECT id, content_hash FROM articles WHERE content_hash = ANY(${hashes})
  `)
  const dbIdByHash = new Map(dbRows.map((r) => [r.content_hash as string, r.id as string]))

  // Resolve each cluster's member set to DB ids; drop unknown articles.
  const incoming: IncomingCluster[] = clusters.map((c, index) => {
    const memberIds = [
      ...new Set(
        (c.articleIds || [])
          .map((id) => {
            const hash = hashById.get(id)
            return hash ? dbIdByHash.get(hash) : undefined
          })
          .filter(Boolean) as string[]
      ),
    ]
    return { index, memberIds }
  })
  const persistable = incoming.filter((c) => c.memberIds.length >= MIN_MEMBERS)
  result.clustersSkipped = clusters.length - persistable.length
  if (persistable.length === 0) return result

  // Load full member sets of recent stories that share at least one member.
  const allMemberIds = [...new Set(persistable.flatMap((c) => c.memberIds))]
  const candidateRows = await retry(() => sql`
    SELECT ca.cluster_id, ca.article_id, sc.last_seen_at
    FROM cluster_articles ca
    JOIN story_clusters sc ON sc.id = ca.cluster_id
    WHERE sc.last_seen_at > now() - make_interval(days => ${CONTINUITY_WINDOW_DAYS})
      AND ca.cluster_id IN (
        SELECT DISTINCT cluster_id FROM cluster_articles WHERE article_id = ANY(${allMemberIds})
      )
  `)
  const existingById = new Map<string, string[]>()
  const lastSeenById = new Map<string, number>()
  for (const row of candidateRows) {
    const members = existingById.get(row.cluster_id as string) || []
    members.push(row.article_id as string)
    existingById.set(row.cluster_id as string, members)
    lastSeenById.set(row.cluster_id as string, new Date(row.last_seen_at as string).getTime())
  }
  const existing: ExistingStory[] = [...existingById.entries()].map(([id, memberIds]) => ({
    id,
    memberIds,
  }))

  const assigned = matchClustersToStories(persistable, existing)

  const articleById = new Map(articles.map((a) => [a.id, a]))
  for (const { index, memberIds } of persistable) {
    const cluster = clusters[index]
    const category = storyCategory((cluster.articleIds || []).map((id) => articleById.get(id)))
    const imageUrls = cluster.imageUrls?.length ? JSON.stringify(cluster.imageUrls) : null
    const severityLevel = cluster.severity?.level ?? null
    const severityLabel = cluster.severity?.label ?? null
    const score = cluster.score ?? null

    let storyId = assigned.get(index)
    if (storyId) {
      await retry(() => sql`
        UPDATE story_clusters SET
          title = ${stripUnstorable(cluster.clusterTitle)},
          -- A story the LLM classifier labelled (migration 007's kind) keeps
          -- its category; to_jsonb reads NULL while the column is absent.
          category = CASE WHEN (to_jsonb(story_clusters) ->> 'kind') IS NOT NULL
                          THEN story_clusters.category ELSE ${category} END,
          score = ${score},
          severity_level = ${severityLevel},
          severity_label = ${stripUnstorable(severityLabel ?? '')},
          image_urls = COALESCE(${imageUrls}::jsonb, image_urls),
          last_seen_at = now()
        WHERE id = ${storyId}
      `)
      const reusedId = storyId
      const added = await retry(() => sql`
        INSERT INTO cluster_articles (cluster_id, article_id)
        SELECT ${reusedId}, a FROM unnest(${memberIds}::text[]) AS x(a)
        ON CONFLICT (cluster_id, article_id) DO NOTHING
        RETURNING article_id
      `)
      result.membersAdded += added.length
      result.storiesUpdated++
    } else {
      // Single statement so the story and its members commit atomically over
      // the Neon HTTP driver — a crash can't leave a memberless orphan story
      // that the continuity JOIN would never find again.
      const inserted = await sql`
        WITH s AS (
          INSERT INTO story_clusters (title, category, score, severity_level, severity_label, image_urls)
          VALUES (${stripUnstorable(cluster.clusterTitle)}, ${category}, ${score}, ${severityLevel}, ${stripUnstorable(severityLabel ?? '')}, ${imageUrls}::jsonb)
          RETURNING id
        ), m AS (
          INSERT INTO cluster_articles (cluster_id, article_id)
          SELECT s.id, x.a FROM s, unnest(${memberIds}::text[]) AS x(a)
          RETURNING article_id
        )
        SELECT s.id, (SELECT count(*) FROM m)::int AS added FROM s
      `
      storyId = inserted[0].id as string
      result.membersAdded += inserted[0].added as number
      result.storiesCreated++
      result.createdIds.push(storyId)
    }
    result.storyIds.push(storyId)
  }

  // Fold older repeats of a continued story into it (planStoryFolds).
  // Strictly additive: vetted loser members are COPIED into the winner, ON
  // CONFLICT DO NOTHING (a re-run adds nothing); the loser keeps its row, its
  // members and its summary, and simply stops being shown because it now
  // sits inside the winner (storyRanking containment), then ages out of the
  // window. Undo: delete the winner rows listed in the fold log lines.
  const folds = planStoryFolds(
    persistable,
    existing.map((story) => ({ ...story, lastSeenAt: lastSeenById.get(story.id) })),
    assigned,
    Date.now()
  )
  const incomingByStory = new Map<string, string[]>()
  for (const { index, memberIds } of persistable) {
    const id = assigned.get(index)
    if (id) incomingByStory.set(id, memberIds)
  }
  const vectorOf = options.vectorOf ?? (() => undefined)
  const foldWinners: string[] = []
  const foldArticles: string[] = []
  const loserOfRow = new Map<string, string>()
  for (const { winnerId, loserId } of folds) {
    const winnerMembers = [
      ...(existingById.get(winnerId) || []),
      ...(incomingByStory.get(winnerId) || []),
    ]
    const copy = vetFoldMembers(winnerMembers, existingById.get(loserId) || [], vectorOf)
    // Nothing left to copy (all inside already, or none vetted): no statement
    if (copy.length === 0) continue
    console.log(`fold ${loserId} -> ${winnerId}: copying ${copy.length} (${copy.join(',')})`)
    for (const articleId of copy) {
      const key = `${winnerId}|${articleId}`
      if (loserOfRow.has(key)) continue // two losers sharing an article: one row
      loserOfRow.set(key, loserId)
      foldWinners.push(winnerId)
      foldArticles.push(articleId)
    }
  }
  if (foldArticles.length > 0) {
    // One statement for every fold of the run
    const added = await retry(() => sql`
      INSERT INTO cluster_articles (cluster_id, article_id)
      SELECT x.c, x.a FROM unnest(${foldWinners}::text[], ${foldArticles}::text[]) AS x(c, a)
      ON CONFLICT (cluster_id, article_id) DO NOTHING
      RETURNING cluster_id, article_id
    `)
    result.membersFolded = added.length
    result.storiesFolded = new Set(
      added.map((r) => loserOfRow.get(`${r.cluster_id}|${r.article_id}`))
    ).size
  }
  return result
}

/**
 * Folds whole stories into a winner, for folds decided outside the
 * clustering (the top-card same-event dedupe, src/lib/evidence/topDedupe):
 * EVERY member of each loser is COPIED into its winner, ON CONFLICT DO
 * NOTHING, in one statement. The same additive shape as persistClusters'
 * folds: nothing is deleted or rewritten, the loser keeps its row, members
 * and summary, and stops being shown because it now sits wholly inside the
 * winner (storyRanking containment). Idempotent; a rerun adds nothing.
 * Returns the rows added, so a fold can be undone by deleting exactly those.
 */
export async function foldWholeStories(
  sql: ReturnType<typeof getSql>,
  folds: StoryFold[],
  retryDelayMs = 1000
): Promise<{ winnerId: string; articleId: string }[]> {
  const pairs = folds.filter((f) => f.winnerId && f.loserId && f.winnerId !== f.loserId)
  if (pairs.length === 0) return []
  const winners = pairs.map((f) => f.winnerId)
  const losers = pairs.map((f) => f.loserId)
  const added = await withRetry(
    () => sql`
      INSERT INTO cluster_articles (cluster_id, article_id)
      SELECT DISTINCT x.w, ca.article_id
      FROM unnest(${winners}::text[], ${losers}::text[]) AS x(w, l)
      JOIN cluster_articles ca ON ca.cluster_id = x.l
      ON CONFLICT (cluster_id, article_id) DO NOTHING
      RETURNING cluster_id, article_id
    `,
    retryDelayMs
  )
  return added.map((r) => ({ winnerId: r.cluster_id as string, articleId: r.article_id as string }))
}
