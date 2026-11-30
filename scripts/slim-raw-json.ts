import './load-env'
import { getSql } from '@/lib/evidence/db'
import { isSlimRawJson, slimRawJsonParam } from '@/lib/evidence/persist'
import { Article } from '@/types'

// Rewrites articles.raw_json to the slim contract (see slimRawJson): only the
// image fields, the source object and sourceType/videoId are kept; everything
// a column already holds (title, url, dates, category, body text) is dropped.
// scripts/compact-storage.ts does the same together with the body cleanup in
// one row rewrite — prefer it; this script stays for the raw_json-only case.
// Idempotent: rows whose raw_json already matches the slim shape are skipped.
//
// Writes only with --apply (`pnpm db:slim --apply`). Optional retention lever,
// OFF by default: EVIDENCE_RAWJSON_NULL_AFTER_DAYS=N additionally nulls
// raw_json on articles published more than N days ago (also --apply only).
const BATCH_SIZE = 500

async function dbStats(): Promise<{ db: string; raw: string }> {
  const sql = getSql()
  const [row] = await sql`
    SELECT pg_size_pretty(pg_database_size(current_database())) AS db,
           pg_size_pretty(coalesce(sum(octet_length(raw_json::text)), 0)) AS raw
    FROM articles
  `
  return { db: row.db as string, raw: row.raw as string }
}

async function main() {
  // Writes only with --apply (the trimmed contract now drops keys older rows
  // still carry, so a bare invocation must not rewrite the table).
  const apply = process.argv.includes('--apply')
  const sql = getSql()
  const before = await dbStats()
  console.log(`before: db ${before.db}, raw_json bytes ${before.raw}`)
  if (!apply) console.log('dry run — counting only; pass --apply to rewrite (or use pnpm db:compact)')

  let scanned = 0
  let updated = 0
  let lastId = ''
  for (;;) {
    const rows = await sql`
      SELECT id, raw_json FROM articles
      WHERE id > ${lastId} AND raw_json IS NOT NULL
      ORDER BY id
      LIMIT ${BATCH_SIZE}
    `
    if (rows.length === 0) break
    lastId = rows[rows.length - 1].id as string
    scanned += rows.length

    const changed = rows
      .filter((r) => !isSlimRawJson(r.raw_json))
      .map((r) => ({
        id: r.id as string,
        // null when nothing is left to keep → SQL NULL (not jsonb 'null')
        slim: slimRawJsonParam(r.raw_json as Partial<Article>),
      }))
    if (changed.length === 0) continue
    if (!apply) {
      updated += changed.length
      continue
    }

    await sql`
      UPDATE articles a
      SET raw_json = x.slim::jsonb
      FROM unnest(
        ${changed.map((r) => r.id)}::text[],
        ${changed.map((r) => r.slim)}::text[]
      ) AS x(id, slim)
      WHERE a.id = x.id
    `
    updated += changed.length
  }
  console.log(`${apply ? 'slimmed' : 'would slim'} ${updated} of ${scanned} rows`)

  const days = Number(process.env.EVIDENCE_RAWJSON_NULL_AFTER_DAYS)
  if (apply && Number.isFinite(days) && days > 0) {
    let pruned = 0
    for (;;) {
      // Each pass nulls rows still matching the predicate, so the matching set
      // strictly shrinks and the loop terminates.
      const rows = await sql`
        UPDATE articles SET raw_json = NULL
        WHERE id IN (
          SELECT id FROM articles
          WHERE raw_json IS NOT NULL
            AND published_at < now() - make_interval(days => ${days})
          LIMIT ${BATCH_SIZE}
        )
        RETURNING id
      `
      pruned += rows.length
      if (rows.length < BATCH_SIZE) break
    }
    console.log(`pruned raw_json on ${pruned} articles published over ${days} days ago`)
  }

  // Chunk pruning lives in scripts/reclaim-space.ts (`pnpm db:reclaim`): the
  // REINDEX this used to run needs headroom for the replacement index, which
  // a project at its size limit — the only time pruning is urgent — does not
  // have. That script drops the index first instead.

  const after = await dbStats()
  console.log(`after: db ${after.db}, raw_json bytes ${after.raw}`)
  console.log('note: freed pages return via (auto)vacuum — logical bytes drop now, file size later')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
