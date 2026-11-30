import './load-env'
import { Client, neon } from '@neondatabase/serverless'
import {
  COMPACT_DEFAULTS,
  CompactArgs,
  Cursor,
  RestoreMerger,
  buildApplyUpdate,
  buildFetchBatch,
  buildRestoreUpdate,
  restoreBaseline,
  startPass,
  RestorePlan,
  RowPlan,
  StoredRow,
  compactBatch,
  isTransientConnectionError,
  parseCompactArgs,
  splitByPayload,
  splitRestoreByPayload,
  toRestorePlan,
} from '@/lib/evidence/compaction'
import { basename } from 'path'
import {
  BackupWriter,
  MIN_FREE_DISK_BYTES,
  newestFirst,
  prepareBackupDir,
  readBackup,
  unreadableFiles,
} from '@/lib/evidence/compactionBackup'

// One-time compaction of rows stored before ingest cleaned text:
//   - articles.body  → plain text (tags/scripts/styles stripped, entities
//     decoded, lead kept once) — the same cleaner ingest now uses
//   - articles.raw_json → only the image fields, source object, sourceType/videoId
//
// No row is ever deleted, and no body is ever emptied (an image-only body
// becomes its alt text or the title). Articles cited in claim_evidence are
// compacted exactly like every other row.
//
// Deploy the clean-text ingest BEFORE running this: ids are text and sort
// lexicographically, so rows ingested during a run can land behind the
// cursor; with the new ingest they are already clean.
//
//   pnpm db:compact                      dry run (default, read-only): scans 2,000
//                                        rows from the cursor, reports what would change
//   pnpm db:compact --apply              rewrite in batches; resumable
//   pnpm db:compact --restore <file> [--restore <file2> …]
//                                        dry run of putting backups' originals back
//                                        (newest file first; first record of an id wins)
//   pnpm db:compact --restore <file> --apply
//   flags: --from <id>  --limit <rows>  --batch <n>  --pause-ms <ms>
//          --vacuum-every <rows>  --max-growth-mb <MB>  --ceiling-mb <MB>
//          --backup-dir <dir>  --reset-cursor
//
// Backup. --apply first checks the backup folder (default backups/, git-
// ignored) is writable with >= 1 GB free, opens a new file there (never
// overwrites one), and appends each batch's original id/body/raw_json to it —
// fsync'ed — before sending that batch's UPDATE.
//
// Disk safety. An UPDATE writes a new row version; the old one stays until
// VACUUM marks it reusable. So --apply runs a plain VACUUM first, then every
// --vacuum-every rewritten rows, so later batches reuse the space earlier ones
// freed. Before every batch it measures the whole cluster (sum of
// pg_database_size, which is what the plan's cap counts) and stops —
// resumably — when it is over --ceiling-mb, or more than --max-growth-mb over
// the baseline taken when the pass started (kept in the cursor across resumes;
// a new pass or a restore takes a fresh one), in both cases after one VACUUM
// to try to get back under. VACUUM runs over a
// WebSocket session (no HTTP request limit), is retried once on a connection
// error, and if it still fails the run stops before rewriting anything else.
// VACUUM FULL is never run: it rewrites the whole table into a new file and
// locks it against the site's reads. Freed space is reused by later ingest.
//
// Resumable and idempotent: the cursor is saved after every batch in
// app_settings (only with --apply). Every rewritten row is stamped
// body_format = 1 (migration 008; --apply refuses without the column) and
// stamped rows are never fetched again, so a finished cursor simply starts a
// new pass from the first id. Each body UPDATE only applies when the body
// still has the md5 that was read. A restore sets body_format back to NULL.

const CURSOR_KEY = 'maintenance:compact-storage:cursor'
const MB = 1_000_000
const mb = (bytes: number) => `${(bytes / MB).toFixed(1)} MB`
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function connectionUrl(): string {
  // Non-pooling URL for VACUUM and long statements, matching db-migrate.ts
  const url =
    process.env.POSTGRES_URL_NON_POOLING || process.env.DATABASE_URL || process.env.POSTGRES_URL
  if (!url) throw new Error('DATABASE_URL is not set')
  return url
}
const getSql = () => neon(connectionUrl())
type Sql = ReturnType<typeof getSql>

/**
 * Dry-run guard: every statement must be a plain SELECT, enforced on the
 * client, so no code path can write without --apply.
 */
function readOnly(sql: Sql): Sql {
  const check = (text: string) => {
    if (!/^\s*SELECT\b/i.test(text) || /\b(INSERT|UPDATE|DELETE|VACUUM|ALTER|DROP|TRUNCATE)\b/i.test(text)) {
      throw new Error(`dry run refused a non-SELECT statement: ${text.trim().slice(0, 60)}`)
    }
  }
  const guarded = ((strings: TemplateStringsArray, ...values: unknown[]) => {
    check(strings.join('$'))
    return sql(strings, ...values)
  }) as Sql
  guarded.query = ((text: string, params?: unknown[]) => {
    check(text)
    return sql.query(text, params)
  }) as Sql['query']
  return guarded
}

/** A deliberate, resumable stop: printed as a message, not a stack trace. */
class StopRun extends Error {}

/** articles.body_format (migration 008) exists. */
async function hasBodyFormat(sql: Sql): Promise<boolean> {
  const rows = await sql`
    SELECT 1 AS present FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'articles' AND column_name = 'body_format'
  `
  return rows.length > 0
}

/** The whole cluster, as the plan's size cap counts it. */
async function clusterSize(sql: Sql): Promise<number> {
  const [r] = await sql`
    SELECT coalesce(sum(pg_database_size(datname)), 0)::bigint AS b
    FROM pg_database WHERE has_database_privilege(datname, 'CONNECT')
  `
  return Number(r.b)
}

async function readCursor(sql: Sql): Promise<Cursor | null> {
  const rows = await sql`SELECT value FROM app_settings WHERE key = ${CURSOR_KEY}`
  return rows.length ? (rows[0].value as Cursor) : null
}

async function writeCursor(sql: Sql, c: Cursor): Promise<void> {
  await sql`
    INSERT INTO app_settings (key, value, updated_at)
    VALUES (${CURSOR_KEY}, ${JSON.stringify(c)}::jsonb, now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
  `
}

/**
 * Plain VACUUM over a WebSocket session (one long statement, not bounded by
 * the HTTP request limit). One retry on a connection error; otherwise stops
 * the run.
 */
async function vacuum(sql: Sql, statement: string, label: string): Promise<number> {
  if (typeof globalThis.WebSocket === 'undefined') {
    throw new StopRun('VACUUM needs a global WebSocket (Node 22 or later). Nothing after the last saved batch was rewritten.')
  }
  for (let attempt = 1; ; attempt++) {
    const started = Date.now()
    const client = new Client(connectionUrl())
    // A connection dropped mid-statement is emitted as an 'error' event; without
    // a listener it would crash the process instead of rejecting the query.
    let dropped: Error | null = null
    client.on('error', (err: Error) => {
      dropped = err
    })
    try {
      await client.connect()
      await client.query(`SET statement_timeout = '30min'`)
      await client.query(statement)
      if (dropped) throw dropped
      const size = await clusterSize(sql)
      console.log(`  ${statement} (${label}) took ${((Date.now() - started) / 1000).toFixed(1)}s — cluster ${mb(size)}`)
      return size
    } catch (err) {
      const secs = ((Date.now() - started) / 1000).toFixed(1)
      const message = (err as Error)?.message || 'connection ended'
      if (attempt === 1 && isTransientConnectionError(err)) {
        console.log(`  ${statement} failed after ${secs}s (${message}); retrying once`)
        await sleep(5000)
        continue
      }
      throw new StopRun(
        `${statement} could not run after ${secs}s (${message}). VACUUM has to finish within 60 s on this ` +
          'connection. Stopped before rewriting more rows; every batch so far is saved in the cursor and the ' +
          'backup. To resume: run `VACUUM articles;` from psql with the non-pooled URL (no time limit there), ' +
          'then re-run `pnpm db:compact --apply` — it continues from the saved cursor.'
      )
    } finally {
      await client.end().catch(() => {})
    }
  }
}

/**
 * Growth guard, before every batch: stop over the absolute ceiling or over
 * baseline + max growth, after one VACUUM to try to get back under. Returns
 * true when it ran a VACUUM.
 */
async function guardGrowth(sql: Sql, args: CompactArgs, baseline: number): Promise<boolean> {
  const over = (size: number) => size >= args.ceilingMb * MB || size - baseline > args.maxGrowthMb * MB
  let size = await clusterSize(sql)
  if (!over(size)) return false
  size = await vacuum(sql, 'VACUUM articles', 'growth guard')
  if (!over(size)) return true
  throw new StopRun(
    `cluster is ${mb(size)}: at or over the ${args.ceilingMb} MB ceiling (--ceiling-mb), or more than ` +
      `${args.maxGrowthMb} MB (--max-growth-mb) over this pass's baseline (${mb(baseline)}), even after VACUUM. ` +
      'Nothing is lost; re-run later to resume, or raise --max-growth-mb if the space is there.'
  )
}

async function fetchBatch(sql: Sql, afterId: string, limit: number, stamped: boolean): Promise<StoredRow[]> {
  const { text, params } = buildFetchBatch(afterId, limit, stamped)
  return (await sql.query(text, params)) as unknown as StoredRow[]
}

async function applyPlans(sql: Sql, plans: RowPlan[]): Promise<number> {
  let applied = 0
  for (const group of splitByPayload(plans)) {
    const { text, params } = buildApplyUpdate(group)
    applied += ((await sql.query(text, params)) as unknown[]).length
  }
  return applied
}

async function report(sql: Sql): Promise<void> {
  const [r] = await sql`
    SELECT count(*)::int AS n,
      (SELECT count(DISTINCT article_id)::int FROM claim_evidence) AS cited,
      pg_total_relation_size('articles')::bigint AS total,
      (SELECT n_dead_tup FROM pg_stat_user_tables WHERE relname = 'articles')::bigint AS dead,
      (SELECT attcompression FROM pg_attribute
        WHERE attrelid = 'articles'::regclass AND attname = 'body') AS body_compression,
      pg_database_size(current_database())::bigint AS db
    FROM articles
  `
  console.log(
    `database ${mb(Number(r.db))}; articles: ${r.n} rows, ${mb(Number(r.total))} with TOAST + indexes, ${r.dead} dead tuples; ` +
      `body compression for new values: ${r.body_compression === 'l' ? 'lz4' : 'pglz (default; apply migration 008 first for lz4)'}`
  )
  console.log(`claim_evidence cites ${r.cited} articles — compacted like every other row; no row is deleted.`)
}

// Stored (post-compression) column bytes: pg_column_size reads the TOAST
// pointer, not the value, so this scans the heap without detoasting.
async function storedColumns(sql: Sql): Promise<{ columns: number; total: number }> {
  const [r] = await sql`
    SELECT (coalesce(sum(pg_column_size(body)), 0) + coalesce(sum(pg_column_size(raw_json)), 0))::bigint AS columns,
      pg_total_relation_size('articles')::bigint AS total
    FROM articles
  `
  return { columns: Number(r.columns), total: Number(r.total) }
}

async function compact(sql: Sql, args: CompactArgs): Promise<void> {
  const startSize = await clusterSize(sql)
  console.log(`cluster size (sum of pg_database_size) before: ${mb(startSize)}`)
  await report(sql)
  console.log('Deploy the clean-text ingest before --apply: rows the old code ingests meanwhile may sort behind the cursor.')

  const stamped = await hasBodyFormat(sql)
  if (!stamped) {
    const msg = 'articles.body_format does not exist yet (migration 008).'
    if (args.apply) throw new StopRun(`${msg} Run \`pnpm db:migrate\` first, then re-run --apply. Nothing was written.`)
    console.log(`${msg} This dry run scans every row; --apply refuses until \`pnpm db:migrate\` has run.`)
  }

  // A pass = one walk over the ids; see startPass for when it is new
  const pass = startPass(await readCursor(sql), args, startSize)
  if (pass.note) console.log(pass.note)
  const cursor = pass.cursor
  const baseline = pass.baseline
  const resumed = !pass.newPass
  console.log(
    `${args.apply ? 'APPLY' : 'DRY RUN (read-only; pass --apply to rewrite)'} from id > '${cursor.lastId}'` +
      (args.limit !== null ? `, at most ${args.limit} rows` : '') +
      `; growth baseline ${mb(baseline)}${resumed ? ' (kept from the start of this pass)' : ''}, ` +
      `stop at ${args.ceilingMb} MB (--ceiling-mb) or baseline + ${args.maxGrowthMb} MB (--max-growth-mb)`
  )

  let backup: BackupWriter | null = null
  if (args.apply) {
    const dir = prepareBackupDir(args.backupDir, MIN_FREE_DISK_BYTES)
    backup = BackupWriter.create(dir)
    console.log(`backup of original rows: ${backup.path}`)
    cursor.baselineBytes = baseline
    // File name only: the local path stays on this machine
    cursor.backups = [...(cursor.backups ?? []), basename(backup.path)]
    await writeCursor(sql, cursor)
  }
  const before = args.apply ? await storedColumns(sql) : { columns: 0, total: 0 }

  let scanned = 0
  let bodyRows = 0
  let rawRows = 0
  let bodyBefore = 0
  let bodyAfter = 0
  let sinceVacuum = 0
  const examples: RowPlan[] = []
  const rawChanges: (string | null)[] = []
  const rawIds: string[] = []
  let backupSample = 0

  try {
    if (args.apply) await vacuum(sql, 'VACUUM articles', 'before the first batch')
    for (;;) {
      const want = args.limit === null ? args.batch : Math.min(args.batch, args.limit - scanned)
      if (want <= 0) break
      const rows = await fetchBatch(sql, cursor.lastId, want, stamped)
      if (rows.length === 0) {
        cursor.done = true
        break
      }
      scanned += rows.length
      // Growth guard before the backup and the UPDATE of this batch
      const guarded = args.apply ? await guardGrowth(sql, args, baseline) : false
      const { plans, records, applied } = await compactBatch(rows, {
        // Dry run: nothing is written anywhere
        appendBackup: (recs) => {
          if (!backup) return
          backup.append(recs) // fsync'ed before update() below runs
        },
        update: async (batchPlans) => (args.apply ? applyPlans(sql, batchPlans) : 0),
      })
      for (const plan of plans) {
        if (plan.body !== null) {
          bodyRows++
          bodyBefore += plan.bodyBytesBefore
          bodyAfter += plan.bodyBytesAfter
          if (examples.length < 5) examples.push(plan)
        }
        if (plan.rawChanged) {
          rawRows++
          if (!args.apply) {
            rawChanges.push(plan.raw)
            rawIds.push(plan.id)
          }
        }
      }
      if (args.apply) {
        if (guarded) sinceVacuum = 0
        cursor.updated += applied
        cursor.bodyBytesSaved += plans.reduce((s, p) => s + p.bodyBytesBefore - p.bodyBytesAfter, 0)
        sinceVacuum += applied
      } else {
        backupSample += records.reduce((s, r) => s + Buffer.byteLength(JSON.stringify(r)) + 1, 0)
      }
      cursor.lastId = rows[rows.length - 1].id
      cursor.scanned += rows.length

      if (args.apply) {
        await writeCursor(sql, cursor)
        console.log(
          `  through ${cursor.lastId}: scanned ${cursor.scanned}, rewrote ${cursor.updated}, ` +
            `body −${mb(cursor.bodyBytesSaved)} so far; backup ${mb(backup?.bytes ?? 0)}`
        )
        if (sinceVacuum >= args.vacuumEvery) {
          await vacuum(sql, 'VACUUM articles', `every ${args.vacuumEvery} rewritten rows`)
          sinceVacuum = 0
        }
        await sleep(args.pauseMs)
      }
    }
  } finally {
    backup?.close()
  }

  console.log(
    `\nscanned ${scanned} rows: ${bodyRows} bodies ${args.apply ? 'rewritten' : 'would change'} ` +
      `(${mb(bodyBefore)} → ${mb(bodyAfter)} of text, −${mb(bodyBefore - bodyAfter)}), ` +
      `${rawRows} raw_json ${args.apply ? 'trimmed' : 'would be trimmed'}`
  )

  if (!args.apply) {
    if (rawIds.length > 0) {
      // jsonb sizes of the current and trimmed raw_json, computed by Postgres (read-only)
      const [s] = await sql`
        SELECT
          (SELECT coalesce(sum(pg_column_size(raw_json)), 0)::bigint FROM articles WHERE id = ANY(${rawIds})) AS before,
          (SELECT coalesce(sum(pg_column_size(x::jsonb)), 0)::bigint FROM unnest(${rawChanges}::text[]) AS t(x)) AS after
      `
      console.log(`raw_json on those rows: ${mb(Number(s.before))} → ${mb(Number(s.after))} stored`)
    }
    console.log(`backup of these originals: ${mb(backupSample)} before gzip`)
    for (const e of examples) {
      console.log(`\n  ${e.id}: ${e.bodyBytesBefore} → ${e.bodyBytesAfter} bytes`)
      console.log(`    after: ${JSON.stringify((e.body ?? '').slice(0, 200))}`)
    }
    const [{ n }] = await sql`SELECT count(*)::int AS n FROM articles WHERE id > ${cursor.lastId}`
    console.log(`\n${n} rows sort after the scanned range. Dry run made no writes.`)
    console.log(
      `Next: pnpm db:compact --apply  (resumable; batch ${COMPACT_DEFAULTS.batch}, VACUUM every ` +
        `${COMPACT_DEFAULTS.vacuumEvery} rows; originals go to ${args.backupDir}/ first, which needs 1 GB free)`
    )
    return
  }

  await writeCursor(sql, cursor)
  await vacuum(sql, 'VACUUM (ANALYZE) articles', 'final')
  const endSize = await clusterSize(sql)
  const after = await storedColumns(sql)
  console.log(`cluster size after: ${mb(endSize)} (before this run ${mb(startSize)}, first-run baseline ${mb(baseline)})`)
  console.log(
    `stored body + raw_json: ${mb(before.columns)} → ${mb(after.columns)}; ` +
      `articles on disk (heap + TOAST + indexes): ${mb(before.total)} → ${mb(after.total)}`
  )
  console.log(`backup: ${backup?.records ?? 0} original rows, ${mb(backup?.bytes ?? 0)} in ${backup?.path}`)
  console.log(
    cursor.done
      ? `complete through ${cursor.lastId}. A later run starts again from the first id and skips clean rows.`
      : `stopped at ${cursor.lastId}; re-run to continue.`
  )
  console.log(
    'Plain VACUUM made the freed pages reusable by future ingest; they are not returned to Neon, ' +
      'so the database size stays near its peak while the archive grows into the space. VACUUM FULL is never run.'
  )
}

async function restore(sql: Sql, args: CompactArgs, files: string[]): Promise<void> {
  const missing = unreadableFiles(files)
  if (missing.length > 0) throw new StopRun(`cannot read backup file(s): ${missing.join(', ')}. Nothing was written.`)
  const startSize = await clusterSize(sql)
  const ordered = newestFirst(files)
  console.log(`cluster size before: ${mb(startSize)}`)
  console.log(
    `${args.apply ? 'RESTORE' : 'RESTORE DRY RUN (read-only; pass --apply to write)'} from ` +
      `${ordered.length} file(s), newest first: ${ordered.join(', ')}`
  )
  const stamped = await hasBodyFormat(sql)
  const baseline = restoreBaseline(startSize)

  const merger = new RestoreMerger()
  let records = 0
  let bodies = 0
  let raws = 0
  let restored = 0
  let stillCompacted = 0
  let changedSince = 0
  let sinceVacuum = 0
  let batch: RestorePlan[] = []
  let flushing = false

  const update = async (group: RestorePlan[]) => {
    const { text, params } = buildRestoreUpdate(group, stamped)
    return (await sql.query(text, params)) as unknown[]
  }

  const flush = async () => {
    if (batch.length === 0) return
    flushing = true
    // Which rows still hold exactly what compaction wrote (read-only)
    const current = await sql`
      SELECT id, md5(body) AS h FROM articles WHERE id = ANY(${batch.map((p) => p.id)})
    `
    const md5ById = new Map(current.map((r) => [r.id as string, r.h as string]))
    for (const p of batch) {
      if (p.body === null) continue
      if (!p.bodyMd5Guard || md5ById.get(p.id) === p.bodyMd5Guard) stillCompacted++
      else changedSince++
    }
    if (args.apply) {
      if (await guardGrowth(sql, args, baseline)) sinceVacuum = 0
      for (const group of splitRestoreByPayload(batch)) {
        const rows = await update(group)
        restored += rows.length
        sinceVacuum += rows.length
      }
      console.log(`  restored ${restored} rows so far`)
      if (sinceVacuum >= args.vacuumEvery) {
        await vacuum(sql, 'VACUUM articles', `every ${args.vacuumEvery} restored rows`)
        sinceVacuum = 0
      }
      await sleep(args.pauseMs)
    }
    batch = []
    flushing = false
  }

  try {
    reading: for (const file of ordered) {
      for await (const rec of readBackup(file)) {
        // Newest file first; per id, each field comes from the first record holding it
        const plan = merger.take(toRestorePlan(rec, args.forceUnguarded))
        if (plan === null) continue
        records++
        if (plan.body !== null) bodies++
        if (plan.rawRestore) raws++
        batch.push(plan)
        if (batch.length >= args.batch) await flush()
        if (args.limit !== null && records >= args.limit) break reading
      }
    }
  } catch (err) {
    // Records read before the failure are restored before stopping
    if (!flushing) {
      try {
        await flush()
      } catch (flushErr) {
        console.error('the pending batch could not be restored either:', flushErr)
      }
    }
    throw err
  }
  await flush()

  console.log(
    `${records} rows in the backup(s): ${bodies} bodies, ${raws} raw_json` +
      (merger.duplicates > 0 ? ` (${merger.duplicates} repeated records skipped)` : '') +
      `. ${stillCompacted} bodies still hold what compaction wrote` +
      (changedSince > 0 ? `; ${changedSince} changed since and are left alone` : '')
  )
  if (!args.apply) {
    console.log(`Dry run made no writes. Next: add --apply to the same command.`)
    return
  }
  await vacuum(sql, 'VACUUM (ANALYZE) articles', 'final')
  console.log(`restored ${restored} rows; cluster size after: ${mb(await clusterSize(sql))}`)
}

async function main() {
  const args = parseCompactArgs(process.argv.slice(2))
  const sql = args.apply ? getSql() : readOnly(getSql())
  if (args.restore !== null) await restore(sql, args, args.restore)
  else await compact(sql, args)
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    if (err instanceof StopRun) console.error(`\nSTOP: ${err.message}`)
    else console.error(err)
    process.exit(1)
  })
