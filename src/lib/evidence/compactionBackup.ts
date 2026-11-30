// Local backup of the original rows scripts/compact-storage.ts rewrites:
// gzip-compressed NDJSON, one gzip member per batch, each fsync'ed to disk
// before that batch's UPDATE is sent. A file is created per run and never
// overwritten. `--restore <file>` reads it back (multi-member gzip is one
// valid .gz stream).
import {
  accessSync,
  closeSync,
  constants,
  createReadStream,
  fsyncSync,
  mkdirSync,
  openSync,
  statSync,
  statfsSync,
  writeSync,
} from 'fs'
import { basename, join, resolve } from 'path'
import { createInterface } from 'readline'
import { createGunzip, gzipSync } from 'zlib'
import type { BackupRecord } from './compaction'

/** Free space the backup folder's disk must have before --apply starts. */
export const MIN_FREE_DISK_BYTES = 1_000_000_000

/** Backup files that do not exist or cannot be read (checked before a restore starts). */
export function unreadableFiles(paths: string[]): string[] {
  return paths.filter((p) => {
    try {
      accessSync(p, constants.R_OK)
      return !statSync(p).isFile()
    } catch {
      return true
    }
  })
}

export function freeDiskBytes(dir: string): number {
  const s = statfsSync(dir)
  return Number(s.bavail) * Number(s.bsize)
}

/**
 * Creates the folder if needed and checks it is writable with enough free
 * disk. Throws a message meant for the operator; nothing has been written to
 * the database at this point.
 */
export function prepareBackupDir(
  dir: string,
  minFreeBytes = MIN_FREE_DISK_BYTES,
  free: (dir: string) => number = freeDiskBytes
): string {
  const abs = resolve(dir)
  try {
    mkdirSync(abs, { recursive: true })
    accessSync(abs, constants.W_OK)
  } catch (err) {
    throw new Error(`backup folder ${abs} is not writable: ${(err as Error).message}`)
  }
  const bytes = free(abs)
  if (bytes < minFreeBytes) {
    throw new Error(
      `only ${(bytes / 1e9).toFixed(2)} GB free under ${abs}; at least ${(minFreeBytes / 1e9).toFixed(1)} GB is required for the backup`
    )
  }
  return abs
}

/** compact-storage-2026-11-29T10-00-00-000Z-1234.ndjson.gz */
export function backupFileName(now = new Date(), pid = process.pid): string {
  return `compact-storage-${now.toISOString().replace(/[:.]/g, '-')}-${pid}.ndjson.gz`
}

export class BackupWriter {
  readonly path: string
  private fd: number
  records = 0
  bytes = 0

  /** Opens a NEW file: fails if `path` already exists (never overwrites). */
  constructor(path: string) {
    this.path = path
    this.fd = openSync(path, 'wx', 0o600)
  }

  static create(dir: string, now = new Date()): BackupWriter {
    return new BackupWriter(join(dir, backupFileName(now)))
  }

  /** Appends one gzip member and fsyncs it; returns only once it is on disk. */
  append(records: BackupRecord[]): void {
    if (records.length === 0) return
    const chunk = gzipSync(records.map((r) => JSON.stringify(r)).join('\n') + '\n')
    let written = 0
    while (written < chunk.length) written += writeSync(this.fd, chunk, written)
    fsyncSync(this.fd)
    this.records += records.length
    this.bytes += chunk.length
  }

  close(): void {
    if (this.fd >= 0) {
      fsyncSync(this.fd)
      closeSync(this.fd)
      this.fd = -1
    }
  }
}

const BACKUP_TIME = /compact-storage-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)/

/** Backup files newest first: by the timestamp in the name, else by mtime. */
export function newestFirst(paths: string[]): string[] {
  const time = (p: string) => {
    const m = BACKUP_TIME.exec(basename(p))
    if (m) {
      const iso = m[1].replace(/^(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/, '$1:$2:$3.$4Z')
      const t = Date.parse(iso)
      if (!Number.isNaN(t)) return t
    }
    return statSync(p).mtimeMs
  }
  return [...paths].map((p) => ({ p, t: time(p) })).sort((a, b) => b.t - a.t).map((x) => x.p)
}

/**
 * Streams a backup file's records (any number of gzip members). A truncated
 * tail — the file cut mid-write, as by a crash during the last append — is
 * treated as end of file with one warning: every completed batch is read.
 * A malformed line before the tail is an error.
 */
export async function* readBackup(
  path: string,
  warn: (message: string) => void = (m) => console.warn(m)
): AsyncGenerator<unknown> {
  const lines = createInterface({ input: createReadStream(path).pipe(createGunzip()), crlfDelay: Infinity })
  const iterator = lines[Symbol.asyncIterator]()
  // One line is held back: only the LAST line may be a half-written record
  let pending: string | null = null
  let n = 0
  for (;;) {
    let line: string
    try {
      const next = await iterator.next()
      if (next.done) break
      line = next.value
    } catch (err) {
      // Truncated gzip stream: the decoded part before the cut ends the file
      if (pending !== null) {
        let rec: unknown
        try {
          rec = JSON.parse(pending)
        } catch {
          rec = undefined // a half-written record of the interrupted batch
        }
        if (rec !== undefined) yield rec
      }
      warn(`⚠️ ${path} ends early (${(err as Error).message}); treated as end of file after line ${n}`)
      return
    }
    if (pending !== null) {
      let rec: unknown
      try {
        rec = JSON.parse(pending)
      } catch {
        throw new Error(`${path}: line ${n} is not valid JSON`)
      }
      yield rec
    }
    n++
    pending = line.trim() ? line : null
  }
  if (pending !== null) {
    let rec: unknown
    try {
      rec = JSON.parse(pending)
    } catch {
      warn(`⚠️ ${path}: line ${n} is incomplete; treated as end of file`)
      return
    }
    yield rec
  }
}
