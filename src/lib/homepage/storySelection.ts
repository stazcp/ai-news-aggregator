import type { NeonQueryFunction } from '@neondatabase/serverless'
import { selectShownStories, type RankInput } from './storyRanking'

/**
 * Which stories the homepage shows, in homepage order. The single source of
 * truth for that choice: the homepage read (dbHomepage) and the batch
 * summariser (evidence/storySummaries: summaries and digests) both go through
 * fetchHomepageClusterRows, so the summariser covers exactly the stories
 * readers will see.
 *
 * One query returns the window's stories with their member rows; the rank,
 * containment, outlet floor and sports cap (storyRanking) run over those rows
 * in JS. Nothing is written.
 *
 * Kept free of Next imports so the ingest scripts can load it under tsx.
 */

/** Stories whose last_seen_at is within this many hours of the newest story are shown. */
export const STORY_WINDOW_HOURS = 48
/** At most this many stories on the homepage. */
export const STORY_LIMIT = 60
/**
 * Safety cap on stories ranked per read (most recently touched first). A 48h
 * window holds about 400; the cap only bounds a pathological backlog.
 */
export const RANK_CANDIDATE_LIMIT = 1000

type Sql = NeonQueryFunction<false, false>

export interface HomepageClusterRow {
  id: string
  title: string
  category: string | null
  summary: string | null
  short_summary?: string | null
  severity_level: number | null
  severity_label: string | null
  /** The stored (write-time) score; not used for ordering. */
  score: number | null
  image_urls: unknown
  /** The read-time rank this row was ordered by (storyRanking). */
  rank_score?: number
  /** Distinct counted outlets. */
  outlet_count?: number
  /** Newest counted article's published_at (ISO). */
  newest_at?: string
  /** LLM story kind (migration 007); null when unclassified or the column is absent. */
  kind?: string | null
  /** Up to 4 distinct member headlines, newest first (the classifier's input). */
  headlines?: string[]
}

/** One member as the query's json_agg returns it. */
export interface MemberJson {
  id: string
  source: string
  title: string
  published_at: string
}

/** One candidate row as the ranking query returns it. */
export interface CandidateRow extends HomepageClusterRow {
  members: MemberJson[] | null
}

/**
 * Ranks candidate rows (already filtered to the window) and applies the page
 * rules and the limit. Pure; exported for tests and the offline replay.
 */
export function selectFromCandidates(
  rows: CandidateRow[],
  anchorMs: number,
  limit = STORY_LIMIT
): HomepageClusterRow[] {
  const inputs = rows.map((row) => {
    const members = (row.members ?? []).map((m) => ({
      id: m.id,
      source: m.source,
      title: m.title ?? '',
      publishedAt: new Date(m.published_at).getTime(),
    }))
    return {
      row,
      id: row.id,
      title: row.title,
      category: row.category,
      kind: row.kind ?? null,
      memberIds: members.map((m) => m.id),
      members,
    } satisfies RankInput & { row: CandidateRow }
  })
  return selectShownStories(inputs, anchorMs, limit).map(
    ({ row, rankScore, outletCount, newestAt, members }) => {
      const { members: _members, ...rest } = row
      const headlines = [
        ...new Set(
          [...members].sort((a, b) => b.publishedAt - a.publishedAt).map((m) => m.title.trim())
        ),
      ]
        .filter(Boolean)
        .slice(0, 4)
      return {
        ...rest,
        kind: row.kind ?? null,
        headlines,
        rank_score: rankScore,
        outlet_count: outletCount,
        newest_at: Number.isFinite(newestAt) ? new Date(newestAt).toISOString() : undefined,
      }
    }
  )
}

/**
 * The homepage's story rows, best first, for a window anchored at
 * clusterAnchor (the newest story's last_seen_at, as an ISO string). One
 * query: the window's stories, each with its member rows (id, outlet slug,
 * headline, published_at); selectFromCandidates does the rest.
 */
export async function fetchHomepageClusterRows(
  sql: Sql,
  clusterAnchor: string
): Promise<HomepageClusterRow[]> {
  const rows = await fetchCandidateRows(sql, clusterAnchor)
  return selectFromCandidates(rows, new Date(clusterAnchor).getTime())
}

/** The window's stories with their member rows, unranked (selectFromCandidates ranks them). */
export async function fetchCandidateRows(sql: Sql, clusterAnchor: string): Promise<CandidateRow[]> {
  return (await sql`
    WITH cand AS (
      SELECT id FROM story_clusters
      WHERE last_seen_at > ${clusterAnchor}::timestamptz - interval '1 hour' * ${STORY_WINDOW_HOURS}
      ORDER BY last_seen_at DESC, id
      LIMIT ${RANK_CANDIDATE_LIMIT}
    ), m AS (
      SELECT ca.cluster_id,
             json_agg(
               json_build_object('id', a.id, 'source', a.source, 'title', a.title,
                                 'published_at', a.published_at)
               ORDER BY a.published_at DESC, a.id
             ) AS members
      FROM cluster_articles ca
      JOIN articles a ON a.id = ca.article_id
      WHERE ca.cluster_id IN (SELECT id FROM cand)
      GROUP BY ca.cluster_id
    )
    -- short_summary and kind via to_jsonb: read NULL (not an error) while
    -- migrations 005 / 007 are not applied, so this deploys before the columns.
    SELECT id, title, category, summary, to_jsonb(story_clusters) ->> 'short_summary' AS short_summary,
           to_jsonb(story_clusters) ->> 'kind' AS kind,
           severity_level, severity_label, score, image_urls, m.members
    FROM story_clusters
    JOIN m ON m.cluster_id = story_clusters.id
  `) as CandidateRow[]
}

/**
 * The rows the homepage will show next, in homepage rank order. Anchored on
 * the newest story exactly as getHomepageDataFromDb anchors it.
 */
export async function fetchHomepageSelection(sql: Sql): Promise<HomepageClusterRow[]> {
  const anchor = await fetchHomepageAnchor(sql)
  return anchor ? fetchHomepageClusterRows(sql, anchor) : []
}

/** The homepage's window anchor (the newest story's last_seen_at, ISO), or null when none. */
export async function fetchHomepageAnchor(sql: Sql): Promise<string | null> {
  const anchorRows = (await sql`
    SELECT max(last_seen_at) AS last_updated FROM story_clusters
  `) as { last_updated: string | Date | null }[]
  const lastUpdated = anchorRows[0]?.last_updated
  if (!lastUpdated) return null
  const anchor = new Date(lastUpdated)
  return isNaN(anchor.getTime()) ? null : anchor.toISOString()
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
