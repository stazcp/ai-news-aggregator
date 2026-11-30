import { mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { gunzipSync, gzipSync } from 'zlib'
import { BackupWriter, backupFileName, newestFirst, prepareBackupDir, readBackup } from '../compactionBackup'
import { backupRecord, compactBatch, md5, planRowCompaction, toRestorePlan, StoredRow } from '../compaction'

// Local files only (an OS temp folder); no database is touched.
let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'compact-backup-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

async function readAll(path: string, warnings: string[] = []): Promise<unknown[]> {
  const out: unknown[] = []
  for await (const r of readBackup(path, (m) => warnings.push(m))) out.push(r)
  return out
}

const oldRow: StoredRow = {
  id: 'ev-1',
  title: 'Title',
  body: 'Lead.\n\n<p>Lead. More &amp; more.</p>',
  raw_json: { id: 'x', title: 't', urlToImage: 'https://example.com/a.jpg', source: { name: 'Example' } },
}

describe('BackupWriter / readBackup', () => {
  it('appends one durable gzip member per batch and reads every record back', async () => {
    const w = BackupWriter.create(dir, new Date('2026-11-30T10:00:00Z'))
    w.append([{ id: 'ev-1', body: '<p>one</p>', newBodyMd5: md5('one') }])
    w.append([{ id: 'ev-2', raw_json: null }, { id: 'ev-3', raw_json: { a: 1 } }])
    w.close()
    expect(w.records).toBe(3)
    expect(w.path).toMatch(/compact-storage-2026-11-30T10-00-00-000Z-\d+\.ndjson\.gz$/)
    // A standard gunzip of the whole file sees all members
    expect(gunzipSync(readFileSync(w.path)).toString().trim().split('\n')).toHaveLength(3)
    expect(await readAll(w.path)).toEqual([
      { id: 'ev-1', body: '<p>one</p>', newBodyMd5: md5('one') },
      { id: 'ev-2', raw_json: null },
      { id: 'ev-3', raw_json: { a: 1 } },
    ])
  })

  it('never overwrites an existing backup file', () => {
    const path = join(dir, backupFileName(new Date('2026-11-30T10:00:00Z'), 1))
    writeFileSync(path, 'existing')
    expect(() => new BackupWriter(path)).toThrow(/EEXIST/)
    expect(readFileSync(path, 'utf8')).toBe('existing')
  })

  it('rejects a corrupt line in the middle of a file', async () => {
    const path = join(dir, 'bad.ndjson.gz')
    writeFileSync(path, gzipSync('{"id":"ev-1"}\n{not json\n{"id":"ev-3"}\n'))
    await expect(readAll(path)).rejects.toThrow(/line 2/)
  })

  it('treats a truncated gzip tail as end of file, keeping every completed batch', async () => {
    const w = BackupWriter.create(dir)
    w.append([{ id: 'ev-1', raw_json: null }, { id: 'ev-2', raw_json: null }])
    w.append([{ id: 'ev-3', raw_json: null }, { id: 'ev-4', raw_json: { a: 'x'.repeat(5000) } }])
    w.close()
    const full = readFileSync(w.path)
    const cut = join(dir, 'cut.ndjson.gz')
    writeFileSync(cut, full.subarray(0, full.length - 40))
    const warnings: string[] = []
    const recs = (await readAll(cut, warnings)) as { id: string }[]
    expect(recs.slice(0, 2).map((r) => r.id)).toEqual(['ev-1', 'ev-2'])
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toMatch(/ends early|incomplete/)
  })

  it('treats a half-written last line as end of file', async () => {
    const path = join(dir, 'half.ndjson.gz')
    writeFileSync(path, gzipSync('{"id":"ev-1"}\n{"id":"ev-2","bo'))
    const warnings: string[] = []
    expect(await readAll(path, warnings)).toEqual([{ id: 'ev-1' }])
    expect(warnings[0]).toMatch(/incomplete/)
  })

  it('orders several backup files newest first by the time in their names', () => {
    const older = join(dir, backupFileName(new Date('2026-11-29T10:00:00Z'), 1))
    const newer = join(dir, backupFileName(new Date('2026-11-30T09:00:00Z'), 2))
    writeFileSync(older, '')
    writeFileSync(newer, '')
    expect(newestFirst([older, newer])).toEqual([newer, older])
  })
})

describe('prepareBackupDir', () => {
  it('creates the folder and accepts it with enough free space', () => {
    const target = join(dir, 'backups')
    expect(prepareBackupDir(target, 1000, () => 10_000)).toBe(target)
  })

  it('refuses when free disk is under the minimum', () => {
    expect(() => prepareBackupDir(dir, 1_000_000_000, () => 500_000_000)).toThrow(/0\.50 GB free/)
  })

  it('refuses a folder that cannot be created or written', () => {
    const file = join(dir, 'a-file')
    writeFileSync(file, 'x')
    expect(() => prepareBackupDir(join(file, 'backups'), 0, () => 1e12)).toThrow(/not writable/)
    if (process.getuid?.() !== 0) {
      const ro = join(dir, 'ro')
      prepareBackupDir(ro, 0, () => 1e12)
      chmodSync(ro, 0o500)
      expect(() => prepareBackupDir(ro, 0, () => 1e12)).toThrow(/not writable/)
      chmodSync(ro, 0o700)
    }
  })
})

describe('compactBatch ordering', () => {
  it('writes the originals to the backup before the UPDATE is sent', async () => {
    const calls: string[] = []
    const result = await compactBatch([oldRow], {
      appendBackup: (records) => {
        calls.push('backup')
        expect(records).toEqual([
          { id: 'ev-1', body: oldRow.body, newBodyMd5: md5('Lead. More & more.'), raw_json: oldRow.raw_json },
        ])
      },
      update: async (plans) => {
        calls.push('update')
        return plans.length
      },
    })
    expect(calls).toEqual(['backup', 'update'])
    expect(result.applied).toBe(1)
  })

  it('sends no UPDATE when the backup cannot be written', async () => {
    const update = jest.fn(async () => 1)
    await expect(
      compactBatch([oldRow], {
        appendBackup: () => {
          throw new Error('ENOSPC')
        },
        update,
      })
    ).rejects.toThrow(/ENOSPC/)
    expect(update).not.toHaveBeenCalled()
  })

  it('touches neither the backup nor the database when nothing changes', async () => {
    const appendBackup = jest.fn()
    const update = jest.fn(async () => 0)
    await compactBatch([{ id: 'ev-2', title: 't', body: 'Clean text.', raw_json: null }], { appendBackup, update })
    expect(appendBackup).not.toHaveBeenCalled()
    expect(update).not.toHaveBeenCalled()
  })
})

describe('restore from a backup file', () => {
  it('round-trips the originals of exactly the fields that were rewritten', async () => {
    const rawOnly: StoredRow = { id: 'ev-2', title: 't', body: null, raw_json: { id: 'x', urlToImage: 'u' } }
    const w = BackupWriter.create(dir)
    const records = [oldRow, rawOnly].map((r) => backupRecord(r, planRowCompaction(r)!))
    w.append(records)
    w.close()

    const plans = (await readAll(w.path)).map((r) => toRestorePlan(r))
    expect(plans[0]).toEqual({
      id: 'ev-1',
      body: oldRow.body,
      bodyMd5Guard: md5('Lead. More & more.'),
      rawRestore: true,
      raw: JSON.stringify(oldRow.raw_json),
    })
    // Body untouched by compaction is not restored; raw_json is
    expect(plans[1]).toEqual({ id: 'ev-2', body: null, bodyMd5Guard: null, rawRestore: true, raw: JSON.stringify(rawOnly.raw_json) })
  })

  it('restores a raw_json that was SQL NULL as NULL', () => {
    expect(toRestorePlan({ id: 'ev-3', raw_json: null })).toEqual({
      id: 'ev-3', body: null, bodyMd5Guard: null, rawRestore: true, raw: null,
    })
  })

  it('rejects malformed records', () => {
    expect(() => toRestorePlan({ body: 'x' })).toThrow(/id/)
    expect(() => toRestorePlan({ id: 'ev-1', body: 3 })).toThrow(/not text/)
    expect(() => toRestorePlan({ id: 'ev-1', body: '' })).toThrow(/empty/)
  })
})
