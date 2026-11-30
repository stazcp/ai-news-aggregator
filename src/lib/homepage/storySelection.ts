import type { NeonQueryFunction } from '@neondatabase/serverless'

/**
 * Which stories the homepage shows, in homepage order. The single source of
 * truth for that choice: the homepage read (dbHomepage) and the batch
 * summariser (evidence/storySummaries) both go through fetchHomepageClusterRows,
 * so the summariser covers exactly the stories readers will see.
 *
 * Kept free of Next imports so the ingest scripts can load it under tsx.
 */

/** Stories whose last_seen_at is within this many hours of the newest story are shown. */
export const STORY_WINDOW_HOURS = 48
/** At most this many stories on the homepage. */
export const STORY_LIMIT = 60

type Sql = NeonQueryFunction<false, false>

export interface HomepageClusterRow {
  id: string
  title: string
  category: string | null
  summary: string | null
  short_summary?: string | null
  severity_level: number | null
  severity_label: string | null
  score: number | null
  image_urls: unknown
}

/**
 * The homepage's story rows, best first, for a window anchored at
 * clusterAnchor (the newest story's last_seen_at, as an ISO string).
 */
export async function fetchHomepageClusterRows(
  sql: Sql,
  clusterAnchor: string
): Promise<HomepageClusterRow[]> {
  return (await sql`
    -- short_summary via to_jsonb: reads NULL (not an error) while migration
    -- 005 has not been applied, so this can deploy before the column exists.
    SELECT id, title, category, summary, to_jsonb(story_clusters) ->> 'short_summary' AS short_summary,
           severity_level, severity_label, score, image_urls
    FROM story_clusters
    WHERE last_seen_at > ${clusterAnchor}::timestamptz - interval '1 hour' * ${STORY_WINDOW_HOURS}
    -- id last: stories persisted in one run share last_seen_at, so equal
    -- scores would otherwise leave rank (and who makes the 60 cut) arbitrary.
    ORDER BY score DESC NULLS LAST, last_seen_at DESC, id
    LIMIT ${STORY_LIMIT}
  `) as HomepageClusterRow[]
}

/**
 * The rows the homepage will show next, in homepage rank order. Anchored on
 * the newest story exactly as getHomepageDataFromDb anchors it.
 */
export async function fetchHomepageSelection(sql: Sql): Promise<HomepageClusterRow[]> {
  const anchorRows = (await sql`
    SELECT max(last_seen_at) AS last_updated FROM story_clusters
  `) as { last_updated: string | Date | null }[]
  const lastUpdated = anchorRows[0]?.last_updated
  if (!lastUpdated) return []
  const anchor = new Date(lastUpdated)
  if (isNaN(anchor.getTime())) return []
  return fetchHomepageClusterRows(sql, anchor.toISOString())
}

/** Ids of the stories the homepage will show next, in homepage rank order. */
export async function fetchHomepageStoryIds(sql: Sql): Promise<string[]> {
  return (await fetchHomepageSelection(sql)).map((row) => row.id)
}

/** How many of the homepage's stories have a stored long summary. */
export async function fetchHomepageCoverage(
  sql: Sql
): Promise<{ total: number; summarized: number }> {
  const rows = await fetchHomepageSelection(sql)
  return {
    total: rows.length,
    summarized: rows.filter((row) => !!row.summary?.trim()).length,
  }
}
