// Pure planning half of scripts/compact-storage.ts: which stored rows change,
// to what, and how the CLI flags parse. No DB access here, so it is unit-tested
// directly; the script only does I/O around it.
import { createHash } from 'crypto'
import { compactStoredBody, isSlimRawJson, slimRawJsonParam } from './persist'
import { Article } from '@/types'

export interface StoredRow {
  id: string
  title: string
  /** null when the SQL prefilter (no "<" or "&") already ruled the body clean */
  body: string | null
  raw_json: unknown
}

export interface RowPlan {
  id: string
  /** New body, or null to leave it as is */
  body: string | null
  /** md5 of the body that was read: the UPDATE only applies if it still matches */
  bodyMd5: string | null
  /** True when raw_json is rewritten (to `raw`, which may be SQL NULL) */
  rawChanged: boolean
  raw: string | null
  bodyBytesBefore: number
  bodyBytesAfter: number
}

const utf8 = (s: string) => Buffer.byteLength(s, 'utf8')

/** Postgres md5(text) over UTF-8 bytes, computed client-side. */
export function md5(text: string): string {
  return createHash('md5').update(text, 'utf8').digest('hex')
}

/**
 * Plans the rewrite of one stored row, or returns null when nothing changes —
 * which is how an already-compacted row is detected and skipped (the cleaner
 * is idempotent, so a cleaned body maps to itself). A body is never planned
 * to become empty: compactStoredBody falls back to the title.
 */
export function planRowCompaction(row: StoredRow): RowPlan | null {
  let body: string | null = null
  if (typeof row.body === 'string') {
    const cleaned = compactStoredBody(row.body, row.title, row.id)
    if (cleaned && cleaned !== row.body) body = cleaned
  }
  const rawChanged = !isSlimRawJson(row.raw_json)
  if (body === null && !rawChanged) return null
  return {
    id: row.id,
    body,
    bodyMd5: body === null ? null : md5(row.body as string),
    rawChanged,
    raw: rawChanged ? slimRawJsonParam(row.raw_json as Partial<Article>) : null,
    bodyBytesBefore: body === null ? 0 : utf8(row.body as string),
    bodyBytesAfter: body === null ? 0 : utf8(body),
  }
}

/**
 * Splits plans into UPDATE statements of bounded parameter size: one article
 * body can be over 1 MB, and each statement is one Neon HTTP request.
 */
export function splitByPayload(plans: RowPlan[], maxBytes = 2_000_000): RowPlan[][] {
  const out: RowPlan[][] = []
  let current: RowPlan[] = []
  let size = 0
  for (const p of plans) {
    const bytes = p.bodyBytesAfter + (p.raw ? utf8(p.raw) : 0) + 100
    if (current.length > 0 && size + bytes > maxBytes) {
      out.push(current)
      current = []
      size = 0
    }
    current.push(p)
    size += bytes
  }
  if (current.length > 0) out.push(current)
  return out
}

export interface CompactArgs {
  apply: boolean
  from: string | null
  limit: number | null
  batch: number
  pauseMs: number
  vacuumEvery: number
  maxGrowthMb: number
  ceilingMb: number
  resetCursor: boolean
  backupDir: string
  /** Backup files to put back (restore mode); repeat --restore for several */
  restore: string[] | null
  /** Restore bodies from records that carry no md5 guard (older/hand-made backups) */
  forceUnguarded: boolean
}

export const COMPACT_DEFAULTS = {
  batch: 200,
  pauseMs: 500,
  // ~3,000 rewritten rows ≈ 6–10 MB of new row versions between VACUUMs
  vacuumEvery: 3000,
  maxGrowthMb: 40,
  // Absolute stop for the whole cluster (sum of pg_database_size), under a 1 GB cap
  ceilingMb: 900,
  dryRunLimit: 2000,
  backupDir: 'backups',
} as const

const VALUE_FLAGS = [
  '--from', '--limit', '--batch', '--pause-ms', '--vacuum-every', '--max-growth-mb',
  '--ceiling-mb', '--backup-dir', '--restore',
]
const BOOLEAN_FLAGS = ['--apply', '--dry-run', '--reset-cursor', '--force-unguarded']

/** A flag's value: present, and not another flag. */
function flagValue(argv: string[], name: string, what: string): string | null {
  const i = argv.indexOf(name)
  if (i < 0) return null
  const value = argv[i + 1]
  if (value === undefined || value === '' || value.startsWith('--')) throw new Error(`${name} needs ${what}`)
  return value
}

function intFlag(argv: string[], name: string): number | null {
  const raw = flagValue(argv, name, 'a non-negative integer')
  if (raw === null) return null
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
    throw new Error(`${name} needs a non-negative integer`)
  }
  return Number(raw)
}

export function parseCompactArgs(argv: string[]): CompactArgs {
  for (let i = 0; i < argv.length; i++) {
    if (VALUE_FLAGS.includes(argv[i])) i++
    else if (!BOOLEAN_FLAGS.includes(argv[i])) throw new Error(`unknown flag ${argv[i]}`)
  }
  const apply = argv.includes('--apply')
  if (apply && argv.includes('--dry-run')) throw new Error('--apply and --dry-run are exclusive')
  const from = flagValue(argv, '--from', 'an article id (e.g. ev-12345)')
  const restoreFiles: string[] = []
  argv.forEach((a, i) => {
    if (a !== '--restore') return
    const value = argv[i + 1]
    if (value === undefined || value === '' || value.startsWith('--')) throw new Error('--restore needs a backup file path')
    restoreFiles.push(value)
  })
  const restore = restoreFiles.length > 0 ? restoreFiles : null
  if (restore !== null && (from !== null || argv.includes('--reset-cursor'))) {
    throw new Error('--restore cannot be combined with --from or --reset-cursor')
  }
  const batch = intFlag(argv, '--batch') ?? COMPACT_DEFAULTS.batch
  if (batch < 1 || batch > 2000) throw new Error('--batch must be 1..2000')
  const ceilingMb = intFlag(argv, '--ceiling-mb') ?? COMPACT_DEFAULTS.ceilingMb
  if (ceilingMb < 1) throw new Error('--ceiling-mb must be at least 1')
  return {
    apply,
    from,
    // A dry compaction scans a sample; --apply and restore run to the end
    limit: intFlag(argv, '--limit') ?? (apply || restore !== null ? null : COMPACT_DEFAULTS.dryRunLimit),
    batch,
    pauseMs: intFlag(argv, '--pause-ms') ?? COMPACT_DEFAULTS.pauseMs,
    vacuumEvery: Math.max(1, intFlag(argv, '--vacuum-every') ?? COMPACT_DEFAULTS.vacuumEvery),
    maxGrowthMb: intFlag(argv, '--max-growth-mb') ?? COMPACT_DEFAULTS.maxGrowthMb,
    ceilingMb,
    resetCursor: argv.includes('--reset-cursor'),
    backupDir: flagValue(argv, '--backup-dir', 'a directory') ?? COMPACT_DEFAULTS.backupDir,
    restore,
    forceUnguarded: argv.includes('--force-unguarded'),
  }
}

/** What --apply writes to the backup file for one rewritten row (originals only). */
export function backupRecord(row: StoredRow, plan: RowPlan): BackupRecord {
  const rec: BackupRecord = { id: plan.id }
  if (plan.body !== null) {
    rec.body = row.body as string
    rec.newBodyMd5 = md5(plan.body)
  }
  if (plan.rawChanged) rec.raw_json = row.raw_json ?? null
  return rec
}

/** One row of a backup file: the original values of the fields that were rewritten. */
export interface BackupRecord {
  id: string
  /** Original body, present only when the body was rewritten */
  body?: string
  /** md5 of the body that was written; a restore only reverts a row still holding it */
  newBodyMd5?: string
  /** Original raw_json (may be null), present only when raw_json was rewritten */
  raw_json?: unknown
}

export interface RestorePlan {
  id: string
  body: string | null
  /** Restore the body only if the row still holds this md5 */
  bodyMd5Guard: string | null
  rawRestore: boolean
  raw: string | null
}

/**
 * Validates one parsed backup line. Throws on a malformed record, and on a
 * body without the md5 of what compaction wrote unless `allowUnguarded`.
 */
export function toRestorePlan(rec: unknown, allowUnguarded = false): RestorePlan {
  if (!rec || typeof rec !== 'object' || typeof (rec as BackupRecord).id !== 'string') {
    throw new Error('backup record without an id')
  }
  const r = rec as BackupRecord
  const hasBody = typeof r.body === 'string'
  if ('body' in r && !hasBody) throw new Error(`backup record ${r.id}: body is not text`)
  if (hasBody && !r.body) throw new Error(`backup record ${r.id}: empty body`)
  if (hasBody && typeof r.newBodyMd5 !== 'string' && !allowUnguarded) {
    throw new Error(
      `backup record ${r.id}: body without newBodyMd5, so a restore could overwrite a later change; ` +
        'pass --force-unguarded to restore such records anyway'
    )
  }
  const rawRestore = Object.prototype.hasOwnProperty.call(r, 'raw_json')
  return {
    id: r.id,
    body: hasBody ? (r.body as string) : null,
    bodyMd5Guard: hasBody ? (typeof r.newBodyMd5 === 'string' ? r.newBodyMd5 : null) : null,
    rawRestore,
    raw: rawRestore && r.raw_json !== null && r.raw_json !== undefined ? JSON.stringify(r.raw_json) : null,
  }
}

/** splitByPayload for restore plans: bounded UPDATE parameter size per statement. */
export function splitRestoreByPayload(plans: RestorePlan[], maxBytes = 2_000_000): RestorePlan[][] {
  const out: RestorePlan[][] = []
  let current: RestorePlan[] = []
  let size = 0
  for (const p of plans) {
    const bytes = utf8(p.body ?? '') + utf8(p.raw ?? '') + 100
    if (current.length > 0 && size + bytes > maxBytes) {
      out.push(current)
      current = []
      size = 0
    }
    current.push(p)
    size += bytes
  }
  if (current.length > 0) out.push(current)
  return out
}

export interface BatchResult {
  plans: RowPlan[]
  records: BackupRecord[]
  applied: number
}

/**
 * One --apply batch: plan the rows, write their originals to the backup
 * (which must be durable when `appendBackup` returns), THEN send the UPDATE.
 * Nothing is written to the database when the backup step throws.
 */
export async function compactBatch(
  rows: StoredRow[],
  deps: { appendBackup: (records: BackupRecord[]) => void; update: (plans: RowPlan[]) => Promise<number> }
): Promise<BatchResult> {
  const planned: { row: StoredRow; plan: RowPlan }[] = []
  for (const row of rows) {
    const plan = planRowCompaction(row)
    if (plan) planned.push({ row, plan })
  }
  const plans = planned.map((p) => p.plan)
  const records = planned.map(({ row, plan }) => backupRecord(row, plan))
  if (plans.length === 0) return { plans, records, applied: 0 }
  deps.appendBackup(records)
  const applied = await deps.update(plans)
  return { plans, records, applied }
}

/**
 * A connection-level failure worth one retry: Postgres connection/shutdown
 * codes, or a dropped socket (which surfaces with an empty message or as
 * "connection ended/terminated").
 */
export function isTransientConnectionError(err: unknown): boolean {
  const e = err as { code?: string; message?: string } | undefined
  if (typeof e?.code === 'string' && /^(08|57P0[1-3]|53300)/.test(e.code)) return true
  const message = (e?.message ?? '').trim()
  if (!message) return true
  return /terminat|ended|reset|timed? ?out|socket|network|ECONN|EPIPE|closed/i.test(message)
}

/**
 * Merges restore records across several backup files read newest first: per
 * id, each field (body, raw_json) is taken from the first record that holds
 * it, so an older file's raw_json still applies when a newer record holds
 * only a body. Keeps only ids and two flags, never the values.
 */
export class RestoreMerger {
  private body = new Set<string>()
  private raw = new Set<string>()
  duplicates = 0

  /** The part of `plan` not already covered, or null when nothing is left. */
  take(plan: RestorePlan): RestorePlan | null {
    const wantBody = plan.body !== null && !this.body.has(plan.id)
    const wantRaw = plan.rawRestore && !this.raw.has(plan.id)
    if (!wantBody && !wantRaw) {
      this.duplicates++
      return null
    }
    if (wantBody) this.body.add(plan.id)
    if (wantRaw) this.raw.add(plan.id)
    return {
      id: plan.id,
      body: wantBody ? plan.body : null,
      bodyMd5Guard: wantBody ? plan.bodyMd5Guard : null,
      rawRestore: wantRaw,
      raw: wantRaw ? plan.raw : null,
    }
  }
}

export interface Statement {
  text: string
  params: unknown[]
}

/** One batch of rows after `afterId`; stamped rows skipped once body_format exists. */
export function buildFetchBatch(afterId: string, limit: number, stamped: boolean): Statement {
  // Bodies without "<" or "&" are already plain, so they are not transferred
  return {
    text:
      `SELECT id, title, CASE WHEN body ~ '[<&]' THEN body END AS body, raw_json FROM articles ` +
      `WHERE id > $1${stamped ? ' AND body_format IS NULL' : ''} ORDER BY id LIMIT $2`,
    params: [afterId, limit],
  }
}

/**
 * The --apply UPDATE for one group of plans. body: only when the md5 still
 * matches what was read; never empty. raw_json: only where rawChanged.
 * body_format = 1 unless the md5 check skipped the body (a row whose body was
 * not sent is plain text already).
 */
export function buildApplyUpdate(plans: RowPlan[]): Statement {
  return {
    text: `UPDATE articles a SET
  body = CASE WHEN x.b IS NOT NULL AND md5(a.body) = x.h THEN coalesce(nullif(x.b, ''), a.body) ELSE a.body END,
  raw_json = CASE WHEN x.rc THEN x.r::jsonb ELSE a.raw_json END,
  body_format = CASE WHEN x.b IS NULL OR md5(a.body) = x.h THEN 1 ELSE a.body_format END
FROM unnest($1::text[], $2::text[], $3::text[], $4::bool[], $5::text[]) AS x(id, b, h, rc, r)
WHERE a.id = x.id
RETURNING a.id`,
    params: [
      plans.map((p) => p.id),
      plans.map((p) => p.body),
      plans.map((p) => p.bodyMd5),
      plans.map((p) => p.rawChanged),
      plans.map((p) => p.raw),
    ],
  }
}

/**
 * The restore UPDATE: body back only on rows still holding what compaction
 * wrote (or unguarded records); raw_json back where recorded; body_format
 * back to NULL (not cleaned) except where a changed body was left alone.
 */
export function buildRestoreUpdate(plans: RestorePlan[], stamped: boolean): Statement {
  const restoreBody = 'x.b IS NOT NULL AND (x.h IS NULL OR md5(a.body) = x.h)'
  return {
    text: `UPDATE articles a SET
  body = CASE WHEN ${restoreBody} THEN x.b ELSE a.body END,
  raw_json = CASE WHEN x.rr THEN x.r::jsonb ELSE a.raw_json END${
    stamped ? `,
  body_format = CASE WHEN x.b IS NULL OR ${restoreBody} THEN NULL ELSE a.body_format END` : ''
  }
FROM unnest($1::text[], $2::text[], $3::text[], $4::bool[], $5::text[]) AS x(id, b, h, rr, r)
WHERE a.id = x.id
RETURNING a.id`,
    params: [
      plans.map((p) => p.id),
      plans.map((p) => p.body),
      plans.map((p) => p.bodyMd5Guard),
      plans.map((p) => p.rawRestore),
      plans.map((p) => p.raw),
    ],
  }
}

/** The backfill cursor stored in app_settings. */
export interface Cursor {
  lastId: string
  scanned: number
  updated: number
  bodyBytesSaved: number
  done: boolean
  /** Cluster size when this pass started (kept across resumes); growth is measured from it */
  baselineBytes?: number
  /** Backup file names (not paths) written by --apply runs of this pass */
  backups?: string[]
}

export interface PassStart {
  cursor: Cursor
  baseline: number
  /** A new walk over the ids, with a fresh baseline */
  newPass: boolean
  note: string | null
}

/**
 * Where a compaction run starts. A new pass (no cursor, a completed pass,
 * --reset-cursor or --from) starts with a fresh baseline and backup list;
 * resuming an unfinished pass keeps both.
 */
export function startPass(
  saved: Cursor | null,
  args: { from: string | null; resetCursor: boolean },
  clusterBytes: number
): PassStart {
  const fresh: Cursor = { lastId: '', scanned: 0, updated: 0, bodyBytesSaved: 0, done: false }
  if (args.from !== null) {
    return { cursor: { ...fresh, lastId: args.from }, baseline: clusterBytes, newPass: true, note: null }
  }
  if (args.resetCursor || !saved) return { cursor: fresh, baseline: clusterBytes, newPass: true, note: null }
  if (saved.done) {
    return {
      cursor: fresh,
      baseline: clusterBytes,
      newPass: true,
      note: 'the previous pass completed; starting a new pass from the first id (stamped rows are skipped)',
    }
  }
  const cursor = { ...saved, done: false }
  return { cursor, baseline: saved.baselineBytes ?? clusterBytes, newPass: saved.baselineBytes === undefined, note: null }
}

/** A restore is its own pass: growth is measured from the cluster size when it starts. */
export function restoreBaseline(clusterBytes: number): number {
  return clusterBytes
}
