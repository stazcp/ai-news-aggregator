import { createHash } from 'crypto'
import {
  COMPACT_DEFAULTS,
  isTransientConnectionError,
  md5,
  parseCompactArgs,
  planRowCompaction,
  splitByPayload,
} from '../compaction'

// Pure planning only — no DB is touched in these tests.

describe('planRowCompaction', () => {
  const legacyRaw = {
    id: 'x', title: 't', url: 'https://example.com/a', publishedAt: '2026-01-01', category: 'Business',
    urlToImage: 'https://example.com/a.jpg', source: { name: 'Example', url: 'https://example.com' },
  }

  it('plans a clean body and a trimmed raw_json for an old row', () => {
    const plan = planRowCompaction({
      id: 'ev-1',
      title: 'Title',
      body: 'Lead.\n\n<p>Lead. More &amp; more.</p>',
      raw_json: legacyRaw,
    })
    expect(plan).not.toBeNull()
    expect(plan!.body).toBe('Lead. More & more.')
    expect(plan!.bodyMd5).toBe(md5('Lead.\n\n<p>Lead. More &amp; more.</p>'))
    expect(plan!.rawChanged).toBe(true)
    expect(JSON.parse(plan!.raw as string)).toEqual({
      urlToImage: 'https://example.com/a.jpg',
      source: { name: 'Example', url: 'https://example.com' },
    })
    expect(plan!.bodyBytesAfter).toBeLessThan(plan!.bodyBytesBefore)
  })

  it('skips a row that is already compacted (idempotent re-run)', () => {
    const first = planRowCompaction({ id: 'ev-1', title: 'T', body: '<p>Text</p>', raw_json: legacyRaw })!
    const again = planRowCompaction({
      id: 'ev-1',
      title: 'T',
      body: first.body,
      raw_json: JSON.parse(first.raw as string),
    })
    expect(again).toBeNull()
  })

  it('leaves the body alone when the SQL prefilter sent none', () => {
    const plan = planRowCompaction({ id: 'ev-1', title: 'T', body: null, raw_json: legacyRaw })!
    expect(plan.body).toBeNull()
    expect(plan.bodyMd5).toBeNull()
    expect(plan.rawChanged).toBe(true)
  })

  it('trims raw_json to SQL NULL when nothing is worth keeping', () => {
    const plan = planRowCompaction({ id: 'ev-1', title: 'T', body: null, raw_json: { id: 'x', title: 't' } })!
    expect(plan.rawChanged).toBe(true)
    expect(plan.raw).toBeNull()
  })

  it('never plans an empty body: an image-only body becomes the title', () => {
    const plan = planRowCompaction({ id: 'ev-1', title: 'A title', body: '<img src="x.jpg">', raw_json: null })!
    expect(plan.body).toBe('A title')
  })

  it('returns null for a clean row with SQL-null raw_json', () => {
    expect(planRowCompaction({ id: 'ev-1', title: 'T', body: 'AT&T and x<y', raw_json: null })).toBeNull()
  })
})

describe('md5', () => {
  it('hashes UTF-8 bytes, as Postgres md5(text) does in a UTF8 database', () => {
    expect(md5('abc')).toBe('900150983cd24fb0d6963f7d28e17f72') // RFC 1321 test vector
    expect(md5('é')).toBe(createHash('md5').update(Buffer.from([0xc3, 0xa9])).digest('hex'))
  })
})

describe('splitByPayload', () => {
  const plan = (bytes: number) => ({
    id: 'x', body: 'b'.repeat(bytes), bodyMd5: 'h', rawChanged: false, raw: null,
    bodyBytesBefore: bytes, bodyBytesAfter: bytes,
  })

  it('groups plans under the byte cap and never splits a single oversized one', () => {
    const groups = splitByPayload([plan(600), plan(600), plan(600), plan(5000)], 1500)
    expect(groups.map((g) => g.length)).toEqual([2, 1, 1])
  })

  it('returns no groups for no plans', () => {
    expect(splitByPayload([])).toEqual([])
  })
})

describe('parseCompactArgs', () => {
  it('is a dry run by default, scanning a bounded sample', () => {
    const a = parseCompactArgs([])
    expect(a.apply).toBe(false)
    expect(a.limit).toBe(COMPACT_DEFAULTS.dryRunLimit)
    expect(a.batch).toBe(200)
  })

  it('needs an explicit --apply, and then has no row limit unless given', () => {
    expect(parseCompactArgs(['--apply']).apply).toBe(true)
    expect(parseCompactArgs(['--apply']).limit).toBeNull()
    expect(parseCompactArgs(['--apply', '--limit', '500']).limit).toBe(500)
  })

  it('parses --from, --pause-ms, --vacuum-every, --max-growth-mb and --reset-cursor', () => {
    const a = parseCompactArgs([
      '--apply', '--from', 'ev-100', '--pause-ms', '0', '--vacuum-every', '1000', '--max-growth-mb', '20', '--reset-cursor',
    ])
    expect(a).toMatchObject({ from: 'ev-100', pauseMs: 0, vacuumEvery: 1000, maxGrowthMb: 20, resetCursor: true })
  })

  it('rejects unknown flags, bad numbers and --apply with --dry-run', () => {
    expect(() => parseCompactArgs(['--aply'])).toThrow(/unknown flag/)
    expect(() => parseCompactArgs(['--limit', 'many'])).toThrow(/integer/)
    expect(() => parseCompactArgs(['--batch', '0'])).toThrow(/batch/)
    expect(() => parseCompactArgs(['--apply', '--dry-run'])).toThrow(/exclusive/)
    expect(() => parseCompactArgs(['--from'])).toThrow(/article id/)
  })

  it('rejects a flag value that is another flag (e.g. --from --apply)', () => {
    expect(() => parseCompactArgs(['--from', '--apply'])).toThrow(/article id/)
    expect(() => parseCompactArgs(['--limit', '--apply'])).toThrow(/integer/)
    expect(() => parseCompactArgs(['--restore', '--apply'])).toThrow(/backup file/)
  })

  it('parses integers strictly', () => {
    for (const bad of ['5abc', '1e3', '-1', '2.5', '0x10']) {
      expect(() => parseCompactArgs(['--limit', bad])).toThrow(/integer/)
    }
  })

  it('parses restore mode, dry by default', () => {
    const a = parseCompactArgs(['--restore', 'backups/x.ndjson.gz'])
    expect(a).toMatchObject({ restore: ['backups/x.ndjson.gz'], apply: false, limit: null })
    expect(parseCompactArgs(['--restore', 'a.gz', '--restore', 'b.gz']).restore).toEqual(['a.gz', 'b.gz'])
    expect(() => parseCompactArgs(['--restore', 'a.gz', '--restore'])).toThrow(/backup file/)
    expect(parseCompactArgs(['--restore', 'f.gz', '--apply']).apply).toBe(true)
    expect(() => parseCompactArgs(['--restore', 'f.gz', '--from', 'ev-1'])).toThrow(/cannot be combined/)
  })

  it('defaults the ceiling to 900 MB and the backup folder to backups/', () => {
    expect(parseCompactArgs([])).toMatchObject({ ceilingMb: 900, backupDir: 'backups', maxGrowthMb: 40 })
    expect(parseCompactArgs(['--ceiling-mb', '850', '--backup-dir', '/tmp/b'])).toMatchObject({
      ceilingMb: 850,
      backupDir: '/tmp/b',
    })
  })
})

describe('isTransientConnectionError', () => {
  it('retries dropped connections, including an empty message', () => {
    for (const e of [new Error(''), new Error('Connection terminated unexpectedly'), new Error('connection ended'),
      Object.assign(new Error('x'), { code: '57P01' }), Object.assign(new Error('x'), { code: '08006' }), undefined]) {
      expect(isTransientConnectionError(e)).toBe(true)
    }
  })

  it('does not retry SQL errors', () => {
    expect(isTransientConnectionError(Object.assign(new Error('permission denied'), { code: '42501' }))).toBe(false)
  })
})
