import {
  FOLD_WINDOW_HOURS,
  isTransientDbError,
  matchClustersToStories,
  persistClusters,
  planStoryFolds,
  vetFoldMembers,
  withRetry,
  type ExistingStory,
  type IncomingCluster,
} from '../clusterPersist'
import { contentHash } from '../persist'
import { getSql } from '../db'
import type { Article, StoryCluster } from '@/types'

jest.mock('../db', () => ({ getSql: jest.fn() }))
const mockGetSql = getSql as jest.MockedFunction<typeof getSql>

const NOW = Date.parse('2026-11-29T12:00:00.000Z')
const hoursAgo = (h: number) => NOW - h * 3_600_000

const story = (id: string, memberIds: string[], lastSeenHours = 6) => ({
  id,
  memberIds,
  lastSeenAt: hoursAgo(lastSeenHours),
})

function plan(incoming: IncomingCluster[], existing: (ExistingStory & { lastSeenAt?: number })[]) {
  return planStoryFolds(incoming, existing, matchClustersToStories(incoming, existing), NOW)
}

describe('planStoryFolds', () => {
  it('folds an older fragment of the continued story into it', () => {
    const existing = [story('st-1', ['a', 'b', 'c']), story('st-2', ['b', 'c', 'd'])]
    const incoming = [{ index: 0, memberIds: ['a', 'b', 'c', 'e'] }]
    expect(plan(incoming, existing)).toEqual([{ winnerId: 'st-1', loserId: 'st-2' }])
  })

  it('needs two shared articles: one shared article never folds a story', () => {
    const existing = [story('st-1', ['a', 'b', 'c']), story('st-2', ['c', 'd'])]
    expect(plan([{ index: 0, memberIds: ['a', 'b', 'c', 'e'] }], existing)).toEqual([])
  })

  it('never folds a story another incoming cluster continued this run', () => {
    const existing = [story('st-1', ['a', 'b', 'c']), story('st-2', ['b', 'c', 'd'])]
    const incoming = [
      { index: 0, memberIds: ['a', 'b', 'c'] },
      { index: 1, memberIds: ['b', 'c', 'd', 'x'] },
    ]
    expect(plan(incoming, existing)).toEqual([])
  })

  it(`never folds a story last seen more than ${FOLD_WINDOW_HOURS}h ago`, () => {
    const existing = [
      story('st-1', ['a', 'b', 'c']),
      story('st-2', ['b', 'c', 'd'], FOLD_WINDOW_HOURS + 1),
    ]
    expect(plan([{ index: 0, memberIds: ['a', 'b', 'c'] }], existing)).toEqual([])
  })

  it('never folds a story that stays mostly outside the winner', () => {
    const existing = [
      story('st-1', ['a', 'b', 'c']),
      story('st-2', ['c', 'e', 'p', 'q', 'r', 's']),
    ]
    expect(plan([{ index: 0, memberIds: ['a', 'b', 'c', 'e'] }], existing)).toEqual([])
  })

  it('folds each loser into one winner only, deterministically', () => {
    const existing = [
      story('st-1', ['a', 'b', 'c']),
      story('st-5', ['x', 'y', 'z']),
      story('st-9', ['a', 'b', 'x', 'y']),
    ]
    const incoming = [
      { index: 0, memberIds: ['a', 'b', 'c', 'x'] },
      { index: 1, memberIds: ['x', 'y', 'z', 'a'] },
    ]
    const folds = plan(incoming, existing)
    expect(folds).toHaveLength(1)
    expect(folds[0].loserId).toBe('st-9')
    expect(plan([...incoming].reverse(), existing)).toEqual(folds)
  })
})

describe('vetFoldMembers', () => {
  const v = (...xs: number[]) => Float32Array.from(xs)
  const vectors: Record<string, Float32Array> = {
    w1: v(1, 0, 0),
    w2: v(0.95, 0.31, 0),
    near: v(0.9, 0.2, 0.1),
    stray: v(0, 0, 1),
  }
  it('copies only members close to the winner centroid, sorted, never ones already inside', () => {
    expect(vetFoldMembers(['w1', 'w2'], ['stray', 'w1', 'near', 'novector'], (id) => vectors[id])).toEqual([
      'near',
    ])
  })
  it('copies nothing when the winner has no vectors', () => {
    expect(vetFoldMembers(['x'], ['near'], (id) => (id === 'near' ? vectors.near : undefined))).toEqual([])
  })
})

describe('withRetry', () => {
  it('retries a transient failure once', async () => {
    const run = jest
      .fn()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce('ok')
    await expect(withRetry(run, 0)).resolves.toBe('ok')
    expect(run).toHaveBeenCalledTimes(2)
  })
  it('does not retry a constraint or syntax error, and gives up after one retry', async () => {
    const constraint = Object.assign(new Error('duplicate key'), { code: '23505' })
    const run = jest.fn().mockRejectedValue(constraint)
    await expect(withRetry(run, 0)).rejects.toBe(constraint)
    expect(run).toHaveBeenCalledTimes(1)
    const flaky = jest.fn().mockRejectedValue(Object.assign(new Error('gone'), { code: '08006' }))
    await expect(withRetry(flaky, 0)).rejects.toThrow('gone')
    expect(flaky).toHaveBeenCalledTimes(2)
  })
  it('classifies SQLSTATEs', () => {
    expect(isTransientDbError({ code: '40001' })).toBe(true)
    expect(isTransientDbError({ code: '42703' })).toBe(false)
    expect(isTransientDbError(new Error('socket hang up'))).toBe(true)
  })
})

describe('persistClusters folds (SQL)', () => {
  const article = (id: string): Article => ({
    id,
    title: id,
    url: `https://example.com/${id}`,
    urlToImage: '',
    publishedAt: new Date(NOW).toISOString(),
    source: { name: 'Outlet', url: '' },
    category: 'World',
  })
  const articles = ['ev-1', 'ev-2', 'ev-3', 'ev-5'].map(article)
  const clusters: StoryCluster[] = [
    { clusterTitle: 'Event', articleIds: articles.map((a) => a.id), score: 1 },
  ]
  const unit = (...xs: number[]) => Float32Array.from(xs)
  // The loser st-2 holds ev-2, ev-3 (also in the winner), ev-4 (same event)
  // and ev-9 (a stray).
  const vectors: Record<string, Float32Array> = {
    'ev-1': unit(1, 0),
    'ev-2': unit(1, 0),
    'ev-3': unit(0.98, 0.2),
    'ev-5': unit(1, 0.05),
    'ev-4': unit(0.95, 0.3),
    'ev-9': unit(0, 1),
  }

  function fakeSql(foldReturns: { cluster_id: string; article_id: string }[], failFirst?: string) {
    const queries: { text: string; values: unknown[] }[] = []
    let failed = false
    const sql = jest.fn((strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.join('?')
      queries.push({ text, values })
      if (failFirst && text.includes(failFirst) && !failed) {
        failed = true
        return Promise.reject(new TypeError('fetch failed'))
      }
      if (text.includes('SELECT id, content_hash FROM articles')) {
        return Promise.resolve(articles.map((a) => ({ id: a.id, content_hash: contentHash(a) })))
      }
      if (text.includes('sc.last_seen_at')) {
        const seen = new Date(NOW - 3_600_000).toISOString()
        return Promise.resolve(
          [
            ['st-1', 'ev-1'],
            ['st-1', 'ev-2'],
            ['st-1', 'ev-3'],
            ['st-2', 'ev-2'],
            ['st-2', 'ev-3'],
            ['st-2', 'ev-4'],
            ['st-2', 'ev-9'],
          ].map(([cluster_id, article_id]) => ({ cluster_id, article_id, last_seen_at: seen }))
        )
      }
      if (text.includes('unnest(?::text[], ?::text[])')) return Promise.resolve(foldReturns)
      if (text.includes('unnest')) return Promise.resolve([{ article_id: 'ev-5' }])
      return Promise.resolve([])
    })
    mockGetSql.mockReturnValue(sql as any)
    return queries
  }

  beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(NOW)
    jest.spyOn(console, 'log').mockImplementation(() => {})
  })
  afterEach(() => jest.restoreAllMocks())

  const persist = () =>
    persistClusters(clusters, articles, { vectorOf: (id) => vectors[id], retryDelayMs: 0 })

  it('copies only vetted loser members, in one ON CONFLICT DO NOTHING statement, touching nothing else', async () => {
    const queries = fakeSql([{ cluster_id: 'st-1', article_id: 'ev-4' }])
    const result = await persist()
    expect(result.storyIds).toEqual(['st-1'])
    expect(result).toMatchObject({ storiesFolded: 1, membersFolded: 1 })

    const folds = queries.filter((q) => q.text.includes('unnest(?::text[], ?::text[])'))
    expect(folds).toHaveLength(1)
    expect(folds[0].text).toContain('ON CONFLICT (cluster_id, article_id) DO NOTHING')
    // ev-9 (stray) is not copied; ev-2/ev-3 are already inside
    expect(folds[0].values).toEqual([['st-1'], ['ev-4']])
    const deletes = queries.filter((q) => /\bDELETE\b/.test(q.text))
    expect(deletes).toHaveLength(1)
    expect(deletes[0].text).toContain('NOT EXISTS (SELECT 1 FROM cluster_articles')
    const updates = queries.filter((q) => /\bUPDATE\b/.test(q.text))
    expect(updates.every((q) => !q.values.includes('st-2'))).toBe(true)
  })

  it('sends no fold statement when nothing is left to copy, and counts nothing on a re-run', async () => {
    const queries = fakeSql([])
    const withoutVectors = await persistClusters(clusters, articles, { retryDelayMs: 0 })
    expect(queries.some((q) => q.text.includes('unnest(?::text[], ?::text[])'))).toBe(false)
    expect(withoutVectors).toMatchObject({ storiesFolded: 0, membersFolded: 0 })
    fakeSql([])
    expect(await persist()).toMatchObject({ storiesFolded: 0, membersFolded: 0 })
  })

  it('retries a transient failure of an idempotent statement once', async () => {
    const queries = fakeSql([{ cluster_id: 'st-1', article_id: 'ev-4' }], 'UPDATE story_clusters SET')
    const result = await persist()
    expect(result.storiesUpdated).toBe(1)
    expect(queries.filter((q) => q.text.includes('UPDATE story_clusters SET'))).toHaveLength(2)
  })
})
