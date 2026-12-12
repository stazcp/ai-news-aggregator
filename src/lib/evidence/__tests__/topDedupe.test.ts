import { foldWholeStories } from '../clusterPersist'
import { dedupeHomepageTop, simulateFolds, topDedupeSummary } from '../topDedupe'
import type { CandidateRow } from '@/lib/homepage/storySelection'

jest.mock('../db', () => ({ getSql: jest.fn() }))

const ANCHOR = '2026-12-10T12:00:00.000Z'
const ANCHOR_MS = Date.parse(ANCHOR)
const hoursAgo = (h: number) => new Date(ANCHOR_MS - h * 3_600_000).toISOString()

/** A story with one member per outlet, `ageHours` old (fresher ranks higher). */
function row(id: string, outlets: string[], ageHours: number): CandidateRow {
  return {
    id,
    title: `Story ${id}`,
    category: 'world',
    summary: null,
    severity_level: null,
    severity_label: null,
    score: null,
    image_urls: null,
    kind: 'news',
    members: outlets.map((source, i) => ({
      id: `${id}-a${i}`,
      source,
      title: `${id} headline from ${source}`,
      published_at: hoursAgo(ageHours),
    })),
  }
}

const rows = [
  row('st-1', ['ap', 'bbc', 'cnn', 'npr'], 1),
  row('st-2', ['ap', 'bbc', 'cnn'], 2),
  row('st-3', ['ft', 'wsj', 'nyt'], 3),
]

/** A tagged-template mock: answers the selection queries, records every statement. */
function mockSql(insertRows: { cluster_id: string; article_id: string }[] = []) {
  const statements: string[] = []
  const fn = jest.fn((strings: TemplateStringsArray) => {
    const text = strings.join('?')
    statements.push(text)
    if (text.includes('max(last_seen_at)')) return Promise.resolve([{ last_updated: ANCHOR }])
    if (text.includes('WITH cand AS')) return Promise.resolve(rows)
    if (text.includes('INSERT INTO cluster_articles')) return Promise.resolve(insertRows)
    return Promise.reject(new Error(`unexpected statement: ${text}`))
  })
  return { sql: fn as never, statements }
}

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {})
  jest.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => jest.restoreAllMocks())

describe('simulateFolds', () => {
  it('a loser folded whole into the winner drops off the page; the rest stay', () => {
    expect(simulateFolds(rows, ANCHOR_MS, [{ winnerId: 'st-1', loserIds: ['st-3'] }])).toEqual({
      hidden: ['st-3'],
      stillShown: [],
    })
  })

  it('with no fold every card is still shown', () => {
    expect(simulateFolds(rows, ANCHOR_MS, [])).toEqual({ hidden: [], stillShown: [] })
  })
})

describe('foldWholeStories', () => {
  it('is one additive INSERT ... ON CONFLICT DO NOTHING: no delete, no update', async () => {
    const { sql, statements } = mockSql([{ cluster_id: 'st-1', article_id: 'st-3-a0' }])
    const added = await foldWholeStories(sql, [{ winnerId: 'st-1', loserId: 'st-3' }], 0)
    expect(added).toEqual([{ winnerId: 'st-1', articleId: 'st-3-a0' }])
    expect(statements).toHaveLength(1)
    expect(statements[0]).toMatch(/INSERT INTO cluster_articles/)
    expect(statements[0]).toMatch(/ON CONFLICT \(cluster_id, article_id\) DO NOTHING/)
    expect(statements[0]).not.toMatch(/\b(DELETE|UPDATE)\b/i)
  })

  it('issues nothing for no folds or a self-fold', async () => {
    const { sql, statements } = mockSql()
    expect(await foldWholeStories(sql, [], 0)).toEqual([])
    expect(await foldWholeStories(sql, [{ winnerId: 'a', loserId: 'a' }], 0)).toEqual([])
    expect(statements).toHaveLength(0)
  })
})

describe('dedupeHomepageTop', () => {
  const call = async () => '{"groups":[[1,3]]}'

  it('folds the lower-ranked card of a group into the highest-ranked one', async () => {
    const { sql, statements } = mockSql([
      { cluster_id: 'st-1', article_id: 'st-3-a0' },
      { cluster_id: 'st-1', article_id: 'st-3-a1' },
    ])
    const r = await dedupeHomepageTop(sql, { call, maxCalls: 1 })
    expect(r.cards.map((c) => c.id)).toEqual(['st-1', 'st-2', 'st-3'])
    expect(r.folds).toEqual([{ winnerId: 'st-1', loserIds: ['st-3'] }])
    expect(r.hidden).toEqual(['st-3'])
    expect(r.membersAdded).toBe(2)
    expect(statements.filter((s) => s.includes('INSERT'))).toHaveLength(1)
    expect(topDedupeSummary(r)).toBe('Top dedupe: 1 call, 1 groups; 1 cards folded (+2 members).')
  })

  it('a dry run writes nothing and never touches the cache', async () => {
    const { sql, statements } = mockSql()
    const cache = { get: jest.fn(), set: jest.fn() }
    const r = await dedupeHomepageTop(sql, { call, cache, maxCalls: 1, dryRun: true })
    expect(r.hidden).toEqual(['st-3'])
    expect(r.membersAdded).toBe(0)
    expect(statements.some((s) => /\b(INSERT|UPDATE|DELETE)\b/.test(s))).toBe(false)
    expect(cache.get).not.toHaveBeenCalled()
    expect(cache.set).not.toHaveBeenCalled()
    expect(topDedupeSummary(r)).toBe('Top dedupe [dry run]: 1 call, 1 groups; 1 cards would fold.')
  })

  it('writes nothing on a malformed reply', async () => {
    const { sql, statements } = mockSql()
    const r = await dedupeHomepageTop(sql, { call: async () => 'nope', maxCalls: 1 })
    expect(r.folds).toEqual([])
    expect(statements.some((s) => s.includes('INSERT'))).toBe(false)
    expect(topDedupeSummary(r)).toBe('Top dedupe: skipped (malformed reply); 0 cards folded (+0 members).')
  })
})
