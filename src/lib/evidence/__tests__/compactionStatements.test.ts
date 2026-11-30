// Backfill mechanics without a database: statement builders and pass/cursor decisions.
import {
  Cursor,
  RestoreMerger,
  buildApplyUpdate,
  buildFetchBatch,
  buildRestoreUpdate,
  restoreBaseline,
  startPass,
  toRestorePlan,
  RowPlan,
  RestorePlan,
} from '../compaction'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { unreadableFiles } from '../compactionBackup'

const plan: RowPlan = {
  id: 'ev-1', body: 'clean', bodyMd5: 'h', rawChanged: true, raw: '{"urlToImage":"u"}',
  bodyBytesBefore: 10, bodyBytesAfter: 5,
}

describe('buildFetchBatch', () => {
  it('skips stamped rows once body_format exists, and only then', () => {
    expect(buildFetchBatch('ev-9', 200, true).text).toMatch(/WHERE id > \$1 AND body_format IS NULL ORDER BY id LIMIT \$2/)
    expect(buildFetchBatch('ev-9', 200, false).text).not.toMatch(/body_format/)
    expect(buildFetchBatch('ev-9', 200, true).params).toEqual(['ev-9', 200])
    expect(buildFetchBatch('', 1, true).text).toMatch(/^SELECT /)
  })
})

describe('buildApplyUpdate', () => {
  const { text, params } = buildApplyUpdate([plan])

  it('stamps body_format = 1 unless the md5 check skipped the body', () => {
    expect(text).toMatch(/body_format = CASE WHEN x\.b IS NULL OR md5\(a\.body\) = x\.h THEN 1 ELSE a\.body_format END/)
  })

  it('writes the body only when the md5 still matches, and never empty', () => {
    expect(text).toMatch(/body = CASE WHEN x\.b IS NOT NULL AND md5\(a\.body\) = x\.h THEN coalesce\(nullif\(x\.b, ''\), a\.body\)/)
    expect(text).toMatch(/raw_json = CASE WHEN x\.rc THEN x\.r::jsonb ELSE a\.raw_json END/)
    expect(text).not.toMatch(/DELETE/i)
    expect(params).toEqual([['ev-1'], ['clean'], ['h'], [true], ['{"urlToImage":"u"}']])
  })
})

describe('buildRestoreUpdate', () => {
  const rp: RestorePlan = { id: 'ev-1', body: '<p>orig</p>', bodyMd5Guard: 'h', rawRestore: true, raw: null }

  it('sets body_format back to NULL when the column exists', () => {
    const { text } = buildRestoreUpdate([rp], true)
    expect(text).toMatch(/body_format = CASE WHEN x\.b IS NULL OR x\.b IS NOT NULL AND \(x\.h IS NULL OR md5\(a\.body\) = x\.h\) THEN NULL/)
    expect(text).toMatch(/body = CASE WHEN x\.b IS NOT NULL AND \(x\.h IS NULL OR md5\(a\.body\) = x\.h\) THEN x\.b/)
  })

  it('leaves body_format out when the column does not exist', () => {
    expect(buildRestoreUpdate([rp], false).text).not.toMatch(/body_format/)
  })

  it('passes raw_json SQL NULL through as null', () => {
    expect(buildRestoreUpdate([rp], true).params[4]).toEqual([null])
  })
})

describe('startPass (baseline and cursor decisions)', () => {
  const args = { from: null, resetCursor: false }
  const unfinished: Cursor = { lastId: 'ev-5', scanned: 5, updated: 4, bodyBytesSaved: 9, done: false, baselineBytes: 600, backups: ['a.gz'] }

  it('takes a fresh baseline on the first run', () => {
    expect(startPass(null, args, 650)).toMatchObject({ baseline: 650, newPass: true, cursor: { lastId: '' } })
  })

  it('keeps the baseline and position when resuming an unfinished pass', () => {
    const p = startPass(unfinished, args, 700)
    expect(p).toMatchObject({ baseline: 600, newPass: false, cursor: { lastId: 'ev-5', backups: ['a.gz'] } })
  })

  it('takes a fresh baseline after a completed pass, on --reset-cursor and on --from', () => {
    const done = { ...unfinished, done: true }
    expect(startPass(done, args, 700)).toMatchObject({ baseline: 700, newPass: true, cursor: { lastId: '' } })
    expect(startPass(done, args, 700).note).toMatch(/new pass/)
    expect(startPass(unfinished, { from: null, resetCursor: true }, 710)).toMatchObject({ baseline: 710, newPass: true })
    const from = startPass(unfinished, { from: 'ev-100', resetCursor: false }, 720)
    expect(from).toMatchObject({ baseline: 720, newPass: true, cursor: { lastId: 'ev-100' } })
    expect(from.cursor.backups).toBeUndefined()
  })

  it('takes a fresh baseline for a restore', () => {
    expect(restoreBaseline(731)).toBe(731)
  })
})

describe('restore across several files', () => {
  it('merges fields per id: an older raw_json still applies after a newer body-only record', () => {
    const m = new RestoreMerger()
    const newer = toRestorePlan({ id: 'ev-1', body: '<p>b</p>', newBodyMd5: 'h' })
    const older = toRestorePlan({ id: 'ev-1', body: '<p>old</p>', newBodyMd5: 'h0', raw_json: { urlToImage: 'u' } })
    expect(m.take(newer)).toMatchObject({ body: '<p>b</p>', rawRestore: false })
    expect(m.take(older)).toEqual({ id: 'ev-1', body: null, bodyMd5Guard: null, rawRestore: true, raw: '{"urlToImage":"u"}' })
    expect(m.take(older)).toBeNull()
    expect(m.duplicates).toBe(1)
  })

  it('refuses a body record without its md5 guard unless forced', () => {
    expect(() => toRestorePlan({ id: 'ev-1', body: '<p>x</p>' })).toThrow(/--force-unguarded/)
    expect(toRestorePlan({ id: 'ev-1', body: '<p>x</p>' }, true).bodyMd5Guard).toBeNull()
    expect(toRestorePlan({ id: 'ev-1', raw_json: null }).rawRestore).toBe(true)
  })

  it('lists backup files that are missing or not readable files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'restore-files-'))
    try {
      const ok = join(dir, 'a.ndjson.gz')
      writeFileSync(ok, '')
      expect(unreadableFiles([ok, join(dir, 'missing.gz'), dir])).toEqual([join(dir, 'missing.gz'), dir])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
