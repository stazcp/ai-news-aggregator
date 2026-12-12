import type { NeonQueryFunction } from '@neondatabase/serverless'
import { fetchHomepageSelection } from '@/lib/homepage/storySelection'
import {
  classifyStories,
  type ClassifyInput,
  type ClassifyStats,
} from '@/lib/clustering/storyClassifier'
import type { JsonBatchCall } from '@/lib/clustering/mergeJudge'

type Sql = NeonQueryFunction<false, false>

/** Stored categories too broad to place a story on a topic tab. */
const GENERIC_CATEGORIES = new Set(['', 'other'])

/** Whether migration 007 (story_clusters.kind) has been applied. */
export async function kindColumnExists(sql: Sql): Promise<boolean> {
  const rows = (await sql`
    SELECT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_name = 'story_clusters' AND column_name = 'kind'
    ) AS ok
  `) as { ok: boolean }[]
  return rows[0]?.ok === true
}

/**
 * Classifies the homepage's unclassified stories (kind IS NULL) and stores
 * category + kind. Order of priority: stories created this run, then those
 * with a generic category ("Other" / empty), then the rest, each in homepage
 * rank order; the call ceiling cuts from the end. A story keeps its
 * classification once set (persistClusters no longer overwrites its
 * category). Without migration 007 nothing is called or written.
 */
export async function classifyHomepageStories(
  sql: Sql,
  opts: { newStoryIds: string[]; call?: JsonBatchCall | null; maxCalls?: number }
): Promise<ClassifyStats & { skippedReason?: string }> {
  const empty: ClassifyStats = { stories: 0, calls: 0, classified: 0, failures: 0, skipped: 0 }
  if (!(await kindColumnExists(sql))) return { ...empty, skippedReason: 'migration 007 not applied' }
  const rows = (await fetchHomepageSelection(sql)).filter((r) => !r.kind)
  if (rows.length === 0) return empty
  const fresh = new Set(opts.newStoryIds)
  const tier = (r: (typeof rows)[number]) =>
    fresh.has(r.id) ? 0 : GENERIC_CATEGORIES.has((r.category ?? '').trim().toLowerCase()) ? 1 : 2
  const ordered = rows
    .map((r, i) => ({ r, i }))
    .sort((a, b) => tier(a.r) - tier(b.r) || a.i - b.i)
    .map(({ r }) => r)
  const inputs: ClassifyInput[] = ordered.map((r) => ({
    id: r.id,
    headlines: r.headlines?.length ? r.headlines : [r.title],
  }))
  const { results, stats } = await classifyStories(inputs, opts)
  if (results.size === 0) return stats
  const ids = [...results.keys()]
  // One statement; a null category keeps the stored one
  await sql`
    UPDATE story_clusters sc SET
      category = COALESCE(x.c, sc.category),
      kind = x.k
    FROM unnest(${ids}::text[], ${ids.map((id) => results.get(id)!.category)}::text[],
                ${ids.map((id) => results.get(id)!.kind)}::text[]) AS x(id, c, k)
    WHERE sc.id = x.id
  `
  return stats
}
