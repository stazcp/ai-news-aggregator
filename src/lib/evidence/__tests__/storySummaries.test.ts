import {
  generateSummaries,
  selectDigestCategories,
  selectStoriesForSummary,
  serializeDigest,
  SummaryCandidate,
  TRENDING_DIGEST_CATEGORY,
} from '../storySummaries'
import { summarizeCategoryDigest, summarizeClusterWithShort } from '@/lib/ai/groq'
import { getSql } from '../db'

// Keep the test hermetic: never construct the real Groq client (which needs
// GROQ_API_KEY at module load) or touch the network.
jest.mock('@/lib/ai/groq', () => ({
  summarizeClusterWithShort: jest.fn(),
  summarizeCategoryDigest: jest.fn(),
}))
jest.mock('../db', () => ({ getSql: jest.fn() }))

const mockSummarizePair = summarizeClusterWithShort as jest.MockedFunction<
  typeof summarizeClusterWithShort
>
const mockSummarizeDigest = summarizeCategoryDigest as jest.MockedFunction<
  typeof summarizeCategoryDigest
>
const mockGetSql = getSql as jest.MockedFunction<typeof getSql>

function candidate(overrides: Partial<SummaryCandidate> & { id: string }): SummaryCandidate {
  return {
    score: 0,
    summary: null,
    summaryArticleCount: null,
    memberCount: 3,
    category: null,
    ...overrides,
  }
}

describe('selectStoriesForSummary', () => {
  it('selects stories with no summary yet, best score first', () => {
    const picked = selectStoriesForSummary([
      candidate({ id: 'st-1', score: 1 }),
      candidate({ id: 'st-2', score: 5 }),
      candidate({ id: 'st-3', score: 3 }),
    ])
    expect(picked).toEqual(['st-2', 'st-3', 'st-1'])
  })

  it('skips summarized stories that have not grown materially', () => {
    const picked = selectStoriesForSummary([
      candidate({ id: 'st-1', summary: 'done', summaryArticleCount: 4, memberCount: 5 }),
    ])
    expect(picked).toEqual([])
  })

  it('reselects a summarized story once membership reaches 1.5x the summarized count', () => {
    const picked = selectStoriesForSummary([
      candidate({ id: 'st-1', summary: 'done', summaryArticleCount: 4, memberCount: 6 }),
      candidate({ id: 'st-2', summary: 'done', summaryArticleCount: 4, memberCount: 5 }),
    ])
    expect(picked).toEqual(['st-1'])
  })

  it('caps the selection at the per-run limit', () => {
    const many = Array.from({ length: 30 }, (_, i) =>
      candidate({ id: `st-${i + 1}`, score: 30 - i })
    )
    expect(selectStoriesForSummary(many)).toHaveLength(20)
  })

  it('breaks equal scores by numeric story id for determinism', () => {
    const picked = selectStoriesForSummary([
      candidate({ id: 'st-10', score: 2 }),
      candidate({ id: 'st-9', score: 2 }),
    ])
    expect(picked).toEqual(['st-9', 'st-10'])
  })
})

describe('selectDigestCategories', () => {
  it('ranks categories by story count, then best score, then name', () => {
    const picked = selectDigestCategories([
      { category: 'Tech', score: 1 },
      { category: 'Tech', score: 2 },
      { category: 'World News', score: 9 },
      { category: 'Business', score: 4 },
    ])
    expect(picked).toEqual(['Tech', 'World News', 'Business'])
  })

  it('ignores stories without a category and caps at the limit', () => {
    const stories = [
      { category: null, score: 99 },
      ...['A', 'B', 'C', 'D', 'E', 'F', 'G'].map((category) => ({ category, score: 1 })),
    ]
    const picked = selectDigestCategories(stories)
    expect(picked).toEqual(['A', 'B', 'C', 'D', 'E', 'F'])
  })
})

describe('serializeDigest', () => {
  // Digest fields come from JSON.parse of raw model text, so a model emitting
  // the characters \ud83d inside its JSON yields a REAL lone surrogate. The
  // strip must run before serialization: since ES2019 JSON.stringify escapes a
  // lone surrogate to ASCII, so stripping the SERIALIZED text matches nothing
  // while Postgres still rejects the escape at ::jsonb.
  const hasEscapedSurrogate = (s: string) => /\\u[dD][89abAB][0-9a-fA-F]{2}/.test(s)

  it('produces a param Postgres will accept at the ::jsonb cast', () => {
    const digest = { lede: 'Rocket \uD83D launch', takeaways: ['a\uDE80b', 'clean'] }

    // The naive version: strip after serializing. Proven inert.
    expect(hasEscapedSurrogate(JSON.stringify(digest))).toBe(true)

    const out = serializeDigest(digest)
    expect(hasEscapedSurrogate(out)).toBe(false)
    expect(JSON.parse(out)).toEqual({ lede: 'Rocket  launch', takeaways: ['ab', 'clean'] })
  })

  it('reaches nested takeaways, not just the lede', () => {
    const out = serializeDigest({ lede: 'ok', takeaways: ['deep \uD83D value'] })
    expect(JSON.parse(out).takeaways[0]).toBe('deep  value')
  })

  it('leaves a clean digest byte-identical to JSON.stringify', () => {
    const digest = { lede: 'Markets moved 🚀 today', takeaways: ['one', 'two'] }
    expect(serializeDigest(digest)).toBe(JSON.stringify(digest))
  })
})

describe('generateSummaries', () => {
  type Call = { query: string; values: unknown[] }
  let calls: Call[]
  let missingShortColumn: boolean

  const MEMBER = {
    id: 'a1',
    title: 'Chip rules tighten',
    body: 'Body text.',
    url: 'https://example.com/a1',
    published_at: '2026-11-21T08:00:00.000Z',
    source: 'reuters',
    raw_json: null,
  }

  beforeEach(() => {
    jest.clearAllMocks()
    jest.spyOn(console, 'warn').mockImplementation(() => {})
    calls = []
    missingShortColumn = false
    const sql = jest.fn((strings: TemplateStringsArray, ...values: unknown[]) => {
      const query = strings.join('?')
      calls.push({ query, values })
      if (query.includes('count(ca.article_id)')) {
        return Promise.resolve([
          {
            id: 'st-1',
            score: 5,
            summary: null,
            summary_article_count: null,
            category: 'Technology',
            member_count: 3,
          },
        ])
      }
      if (query.includes('FROM cluster_articles ca')) return Promise.resolve([MEMBER])
      if (query.includes('UPDATE story_clusters') && query.includes('short_summary')) {
        if (missingShortColumn) {
          return Promise.reject(
            Object.assign(new Error('column "short_summary" does not exist'), { code: '42703' })
          )
        }
      }
      if (query.includes('SELECT category FROM category_digests')) return Promise.resolve([])
      if (query.includes('SELECT title, summary FROM story_clusters')) {
        return Promise.resolve([{ title: 'Chip rules tighten', summary: 'Long.' }])
      }
      return Promise.resolve([])
    })
    mockGetSql.mockReturnValue(sql as any)
    mockSummarizePair.mockResolvedValue({
      long: 'A long paragraph about chips. It has several sentences.',
      short: 'Chip export rules tightened this week.',
    })
    mockSummarizeDigest.mockResolvedValue(JSON.stringify({ lede: 'Chips lead.', takeaways: [] }))
  })

  afterEach(() => jest.restoreAllMocks())

  it('stores the short summary from the same call as the long one', async () => {
    const result = await generateSummaries(['st-1'])

    expect(mockSummarizePair).toHaveBeenCalledTimes(1)
    // Batch prompts keep the larger 12 x 700 caps; only the live path uses 8 x 400.
    expect(mockSummarizePair.mock.calls[0][1]).toEqual({ articles: 12, chars: 700 })
    const update = calls.find((c) => c.query.includes('UPDATE story_clusters'))!
    expect(update.query).toContain('short_summary')
    expect(update.values).toContain('A long paragraph about chips. It has several sentences.')
    expect(update.values).toContain('Chip export rules tightened this week.')
    expect(result.summariesGenerated).toBe(1)
  })

  it('still writes the long summary when the short_summary column does not exist yet', async () => {
    missingShortColumn = true

    const result = await generateSummaries(['st-1'])

    const updates = calls.filter((c) => c.query.includes('UPDATE story_clusters'))
    expect(updates).toHaveLength(2)
    expect(updates[1].query).not.toContain('short_summary')
    expect(updates[1].values).toContain('A long paragraph about chips. It has several sentences.')
    expect(result.summariesGenerated).toBe(1)
  })

  it("stores a whole-day digest under 'trending' before the category digests", async () => {
    const result = await generateSummaries(['st-1'])

    const inserts = calls.filter((c) => c.query.includes('INSERT INTO category_digests'))
    expect(inserts.map((c) => c.values[0])).toEqual([TRENDING_DIGEST_CATEGORY, 'Technology'])
    expect(result.digestsGenerated).toBe(2)
    expect(result.groqCalls).toBe(3)
  })

  it("refreshes the trending digest every run (upsert) but keeps category digests write-once", async () => {
    // Wrap the beforeEach sql so only the "already stored today" lookup changes.
    const inner = (mockGetSql.getMockImplementation() as any)()
    mockGetSql.mockReturnValue(((strings: TemplateStringsArray, ...values: unknown[]) => {
      if (strings.join('?').includes('SELECT category FROM category_digests')) {
        calls.push({ query: strings.join('?'), values })
        return Promise.resolve([{ category: TRENDING_DIGEST_CATEGORY }, { category: 'Technology' }])
      }
      return inner(strings, ...values)
    }) as any)

    await generateSummaries(['st-1'])

    const inserts = calls.filter((c) => c.query.includes('INSERT INTO category_digests'))
    expect(inserts.map((c) => c.values[0])).toEqual([TRENDING_DIGEST_CATEGORY])
    expect(inserts[0].query).toContain('DO UPDATE SET digest = EXCLUDED.digest')
  })

  it('category digests still insert with ON CONFLICT DO NOTHING', async () => {
    await generateSummaries(['st-1'])

    const category = calls.find(
      (c) => c.query.includes('INSERT INTO category_digests') && c.values[0] === 'Technology'
    )!
    expect(category.query).toContain('DO NOTHING')
  })

  it('budgets a call for the trending digest so 20 summaries never starve the 6th category', async () => {
    const categories = ['A', 'B', 'C', 'D', 'E', 'F']
    const ids = Array.from({ length: 20 }, (_, i) => `st-${i + 1}`)
    const inner = (mockGetSql.getMockImplementation() as any)()
    mockGetSql.mockReturnValue(((strings: TemplateStringsArray, ...values: unknown[]) => {
      if (strings.join('?').includes('count(ca.article_id)')) {
        return Promise.resolve(
          ids.map((id, i) => ({
            id,
            score: 20 - i,
            summary: null,
            summary_article_count: null,
            category: categories[i % categories.length],
            member_count: 3,
          }))
        )
      }
      return inner(strings, ...values)
    }) as any)

    const result = await generateSummaries(ids)

    expect(result.summariesGenerated).toBe(20)
    expect(result.digestsGenerated).toBe(7)
    expect(result.groqCalls).toBe(27)
  })
})
