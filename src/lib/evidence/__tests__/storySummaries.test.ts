import {
  generateSummaries,
  maxSummariesPerRun,
  needsSummary,
  selectDigestCategories,
  selectStoriesForSummary,
  serializeDigest,
  SummaryCandidate,
  decideSummaryExit,
  minHomepageCoverage,
  readCoverageWithRetry,
  MAX_CONSECUTIVE_FAILURES,
  TRENDING_DIGEST_CATEGORY,
} from '../storySummaries'
import { summarizeCategoryDigest, summarizeClusterWithShort } from '@/lib/ai/groq'
import { fetchHomepageStoryIds } from '@/lib/homepage/storySelection'
import { GroqTransportError } from '@/lib/ai/groqErrors'
import { getSql } from '../db'

// Keep the test hermetic: never construct the real Groq client (which needs
// GROQ_API_KEY at module load) or touch the network.
jest.mock('@/lib/ai/groq', () => ({
  summarizeClusterWithShort: jest.fn(),
  summarizeCategoryDigest: jest.fn(),
}))
jest.mock('../db', () => ({ getSql: jest.fn() }))
jest.mock('@/lib/homepage/storySelection', () => ({
  STORY_LIMIT: 60,
  fetchHomepageStoryIds: jest.fn(),
  fetchHomepageCoverage: jest.fn(),
}))
const mockHomepageIds = fetchHomepageStoryIds as jest.MockedFunction<typeof fetchHomepageStoryIds>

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
  it('selects stories with no summary yet, keeping homepage rank order', () => {
    const picked = selectStoriesForSummary([
      candidate({ id: 'st-2', score: 5 }),
      candidate({ id: 'st-3', score: 3 }),
      candidate({ id: 'st-1', score: 1 }),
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

  it('puts uncovered stories first, then stale ones, each in homepage rank order', () => {
    const stale = { summary: 'done', summaryArticleCount: 2, memberCount: 4 }
    const picked = selectStoriesForSummary([
      candidate({ id: 'st-1', ...stale }),
      candidate({ id: 'st-2' }),
      candidate({ id: 'st-3', ...stale }),
      candidate({ id: 'st-4' }),
    ])
    expect(picked).toEqual(['st-2', 'st-4', 'st-1', 'st-3'])
    expect(
      selectStoriesForSummary(
        [candidate({ id: 'st-1', ...stale }), candidate({ id: 'st-2' })],
        1
      )
    ).toEqual(['st-2'])
  })

  it('caps the selection at the per-run limit, cutting from the bottom of the page', () => {
    const many = Array.from({ length: 80 }, (_, i) => candidate({ id: `st-${i + 1}` }))
    const picked = selectStoriesForSummary(many)
    expect(picked).toHaveLength(60)
    expect(picked[0]).toBe('st-1')
    expect(picked[59]).toBe('st-60')
  })
})

describe('needsSummary', () => {
  const NOW = Date.parse('2026-11-29T12:00:00Z')
  const current = {
    summary: 'done',
    summaryArticleCount: 4,
    memberCount: 4,
    shortColumnExists: true,
    shortSummary: 'One sentence card line for the story here.',
    summaryGeneratedAt: '2026-11-29T06:00:00Z',
  }

  it('is false for a current summary with its short line', () => {
    expect(needsSummary(candidate({ id: 'st-1', ...current }), NOW)).toBe(false)
  })

  it('is true when the short line is missing and the summary is a day old', () => {
    const c = candidate({
      id: 'st-1',
      ...current,
      shortSummary: null,
      summaryGeneratedAt: '2026-11-28T11:00:00Z',
    })
    expect(needsSummary(c, NOW)).toBe(true)
  })

  it('does not retry a missing short line written in the last 24h', () => {
    expect(needsSummary(candidate({ id: 'st-1', ...current, shortSummary: null }), NOW)).toBe(false)
  })

  it('ignores a missing short line before migration 005 adds the column', () => {
    const c = candidate({
      id: 'st-1',
      ...current,
      shortColumnExists: false,
      shortSummary: null,
      summaryGeneratedAt: null,
    })
    expect(needsSummary(c, NOW)).toBe(false)
  })
})

describe('maxSummariesPerRun', () => {
  afterEach(() => {
    delete process.env.SUMMARY_MAX_PER_RUN
    jest.restoreAllMocks()
  })

  it('defaults to 60, accepts plain integers, clamps to the selection limit', () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {})
    expect(maxSummariesPerRun()).toBe(60)
    process.env.SUMMARY_MAX_PER_RUN = '15'
    expect(maxSummariesPerRun()).toBe(15)
    process.env.SUMMARY_MAX_PER_RUN = '500'
    expect(maxSummariesPerRun()).toBe(60)
    process.env.SUMMARY_MAX_PER_RUN = '0'
    expect(maxSummariesPerRun()).toBe(0)
  })

  it.each(['-3', '1.5', '12abc', 'ten'])('rejects %p with a warning and uses 60', (raw) => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
    process.env.SUMMARY_MAX_PER_RUN = raw
    expect(maxSummariesPerRun()).toBe(60)
    expect(warn).toHaveBeenCalled()
  })
})

describe('decideSummaryExit', () => {
  const run = (over: Record<string, unknown> = {}) => ({
    summariesGenerated: 10,
    digestsGenerated: 2,
    groqCalls: 12,
    summaryCalls: 10,
    summaryFailures: 0,
    digestFailures: 0,
    ...over,
  })
  const base = {
    keyMissing: false,
    inCI: true,
    coverage: { total: 60, summarized: 60 },
    minCoverage: 0.8,
  }

  it('is green and quiet with full coverage and no failures, still printing one summary line', () => {
    const d = decideSummaryExit({ ...base, result: run() })
    expect(d).toEqual({
      exitCode: 0,
      summaryLine:
        'summaries: 10 calls, 10 written, 0 failed (2 digests); homepage coverage 60/60 (100%)',
    })
  })

  it('fails on a 401 from the preflight or a call, whatever the coverage', () => {
    for (const input of [
      { ...base, preflightAuthStatus: 401 },
      { ...base, result: run({ authStatus: 401 }) },
    ]) {
      const d = decideSummaryExit(input)
      expect(d.exitCode).toBe(1)
      expect(d.failure).toBe(
        'Groq rejected the API key (HTTP 401); rotate the GROQ_API_KEY secret'
      )
    }
  })

  it('treats a 403 as a failure only through coverage', () => {
    const ok = decideSummaryExit({
      ...base,
      result: run({ authStatus: 403, summaryFailures: 1, stopReason: 'denied' }),
      coverage: { total: 60, summarized: 55 },
    })
    expect(ok.exitCode).toBe(0)
    expect(ok.warning).toContain('denied')
    const low = decideSummaryExit({
      ...base,
      result: run({ authStatus: 403 }),
      coverage: { total: 60, summarized: 30 },
    })
    expect(low.exitCode).toBe(1)
    expect(low.failure).toContain('coverage 50% is below 80%')
  })

  it('fails on a missing key in CI and only warns locally', () => {
    expect(decideSummaryExit({ ...base, keyMissing: true }).exitCode).toBe(1)
    const local = decideSummaryExit({
      ...base,
      keyMissing: true,
      inCI: false,
      coverage: { total: 60, summarized: 0 },
    })
    expect(local.exitCode).toBe(0)
    expect(local.warning).toContain('GROQ_API_KEY is not set')
  })

  it('fails below the coverage floor even when some calls succeeded', () => {
    const d = decideSummaryExit({
      ...base,
      result: run({ summariesGenerated: 1, summaryFailures: 9 }),
      coverage: { total: 60, summarized: 47 },
    })
    expect(d.exitCode).toBe(1)
  })

  it('warns with counts and coverage when some calls failed but coverage holds', () => {
    const d = decideSummaryExit({
      ...base,
      result: run({ summariesGenerated: 8, summaryFailures: 2 }),
      coverage: { total: 60, summarized: 48 },
    })
    expect(d.exitCode).toBe(0)
    expect(d.warning).toBe('2 summary/digest calls failed, coverage 80% (min 80%)')
  })

  it('fails on a run 401 even when the preflight saw a 403', () => {
    const d = decideSummaryExit({
      ...base,
      preflightAuthStatus: 403,
      result: run({ authStatus: 401 }),
    })
    expect(d.exitCode).toBe(1)
    expect(d.failure).toContain('Groq rejected the API key')
  })

  it('floors the measured percent so a miss never prints as "80% is below 80%"', () => {
    const d = decideSummaryExit({ ...base, result: run(), coverage: { total: 1000, summarized: 799 } })
    expect(d.exitCode).toBe(1)
    expect(d.failure).toBe('homepage summary coverage 79% is below 80%')
    const odd = decideSummaryExit({
      ...base,
      result: run(),
      minCoverage: 0.7,
      coverage: { total: 100, summarized: 69 },
    })
    expect(odd.failure).toBe('homepage summary coverage 69% is below 70%')
  })

  it('warns "coverage unknown" when coverage could not be read, but still applies 401 and missing key', () => {
    const unknown = decideSummaryExit({ ...base, result: run(), coverage: null })
    expect(unknown.exitCode).toBe(0)
    expect(unknown.warning).toContain('coverage unknown')
    expect(unknown.summaryLine).toContain('homepage coverage unknown')
    expect(
      decideSummaryExit({ ...base, coverage: null, result: run({ authStatus: 401 }) }).exitCode
    ).toBe(1)
    expect(decideSummaryExit({ ...base, coverage: null, keyMissing: true }).exitCode).toBe(1)
  })

  it('treats an empty homepage as covered', () => {
    expect(
      decideSummaryExit({ ...base, result: run(), coverage: { total: 0, summarized: 0 } }).exitCode
    ).toBe(0)
  })
})

describe('minHomepageCoverage', () => {
  afterEach(() => {
    delete process.env.SUMMARY_MIN_COVERAGE
    jest.restoreAllMocks()
  })

  it.each([
    [undefined, 0.8],
    ['', 0.8],
    ['  ', 0.8],
    ['0.65', 0.65],
    ['1', 1],
    ['80', 0.8],
    ['100', 1],
    ['1.5', 0.015],
  ])('reads %p as %p without warning', (raw, expected) => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
    if (raw !== undefined) process.env.SUMMARY_MIN_COVERAGE = raw
    expect(minHomepageCoverage()).toBeCloseTo(expected)
    expect(warn).not.toHaveBeenCalled()
  })

  it.each(['-0.5', '101', 'abc', '80%', '1e2'])('warns on %p and uses 0.8', (raw) => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
    process.env.SUMMARY_MIN_COVERAGE = raw
    expect(minHomepageCoverage()).toBe(0.8)
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('warns when it resolves to 0', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
    process.env.SUMMARY_MIN_COVERAGE = '0'
    expect(minHomepageCoverage()).toBe(0)
    expect(String(warn.mock.calls[0][0])).toContain('disabled')
  })
})

describe('readCoverageWithRetry', () => {
  beforeEach(() => jest.spyOn(console, 'warn').mockImplementation(() => {}))
  afterEach(() => jest.restoreAllMocks())

  it('retries a failed read once', async () => {
    const read = jest
      .fn()
      .mockRejectedValueOnce(new Error('connection reset'))
      .mockResolvedValueOnce({ total: 60, summarized: 50 })
    expect(await readCoverageWithRetry(read, 2, 0)).toEqual({ total: 60, summarized: 50 })
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('returns null when both reads fail', async () => {
    const read = jest.fn().mockRejectedValue(new Error('db down'))
    expect(await readCoverageWithRetry(read, 2, 0)).toBeNull()
    expect(read).toHaveBeenCalledTimes(2)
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
    jest.spyOn(console, 'log').mockImplementation(() => {})
    mockHomepageIds.mockResolvedValue(['st-1'])
    calls = []
    missingShortColumn = false
    const sql = jest.fn((strings: TemplateStringsArray, ...values: unknown[]) => {
      const query = strings.join('?')
      calls.push({ query, values })
      if (query.includes('AS member_count')) {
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
      // Digest inputs: the requested homepage stories, by id
      if (query.includes('SELECT id, title, summary FROM story_clusters')) {
        return Promise.resolve(
          (values[0] as string[]).map((id) => ({ id, title: 'Chip rules tighten', summary: 'Long.' }))
        )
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
      if (strings.join('?').includes('AS member_count')) {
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

    mockHomepageIds.mockResolvedValue(ids)

    const result = await generateSummaries(ids)

    expect(result.summariesGenerated).toBe(20)
    expect(result.digestsGenerated).toBe(7)
    expect(result.groqCalls).toBe(27)
  })

  function withCandidates(rows: Record<string, unknown>[]) {
    const inner = (mockGetSql.getMockImplementation() as any)()
    mockGetSql.mockReturnValue(((strings: TemplateStringsArray, ...values: unknown[]) => {
      if (strings.join('?').includes('AS member_count')) return Promise.resolve(rows)
      return inner(strings, ...values)
    }) as any)
  }
  const row = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    score: 1,
    summary: null,
    summary_article_count: null,
    summary_generated_at: null,
    category: 'Technology',
    short_summary: null,
    has_short_column: true,
    member_count: 3,
    ...extra,
  })

  it('summarises homepage stories the run did not touch, in homepage order, skipping current ones', async () => {
    mockHomepageIds.mockResolvedValue(['st-7', 'st-1', 'st-3'])
    withCandidates([
      row('st-1'),
      row('st-3'),
      row('st-7', {
        summary: 'Current.',
        short_summary: 'A current one sentence card line here.',
        summary_article_count: 3,
      }),
    ])

    const result = await generateSummaries(['st-1'])

    const updated = calls
      .filter((c) => c.query.includes('UPDATE story_clusters'))
      .map((c) => c.values[c.values.length - 1])
    expect(updated).toEqual(['st-1', 'st-3'])
    expect(result.summaryCalls).toBe(2)
  })

  it('stops the ceiling at SUMMARY_MAX_PER_RUN', async () => {
    process.env.SUMMARY_MAX_PER_RUN = '2'
    try {
      mockHomepageIds.mockResolvedValue(['st-1', 'st-2', 'st-3'])
      withCandidates([row('st-1'), row('st-2'), row('st-3')])
      const result = await generateSummaries([])
      expect(result.summaryCalls).toBe(2)
    } finally {
      delete process.env.SUMMARY_MAX_PER_RUN
    }
  })

  it.each([
    [401, 'Groq rejected the API key (HTTP 401, code invalid_api_key)'],
    [403, 'Groq denied access (key lacks access, or the network is blocked) (HTTP 403, code invalid_api_key)'],
  ])('stops calling on HTTP %i, recording a secret-free reason', async (status, reason) => {
    mockSummarizePair.mockRejectedValue(
      Object.assign(new Error('Invalid API Key gsk_secret'), { status, code: 'invalid_api_key' })
    )

    const result = await generateSummaries(['st-1'])

    expect(result.authStatus).toBe(status)
    expect(result.stopReason).toBe(reason)
    expect(result.stopReason).not.toContain('gsk_')
    expect(mockSummarizeDigest).not.toHaveBeenCalled()
  })

  it('records the attempt time on an unusable reply for a story that already has a summary', async () => {
    mockSummarizePair.mockResolvedValue(null)
    withCandidates([
      row('st-1', {
        summary: 'Old.',
        summary_article_count: 3,
        summary_generated_at: '2026-01-01T00:00:00Z',
      }),
    ])

    const result = await generateSummaries(['st-1'])

    expect(result.summaryCalls).toBe(1)
    expect(result.summaryFailures).toBe(1)
    const touch = calls.find(
      (c) => c.query.includes('UPDATE story_clusters') && c.query.includes('summary IS NOT NULL')
    )!
    expect(touch.query).toContain('summary_generated_at = now()')
    expect(touch.query).not.toContain('summary =')
  })

  it('never overwrites a stored short summary with NULL', async () => {
    mockSummarizePair.mockResolvedValue({ long: 'A long paragraph. More.', short: null })

    await generateSummaries(['st-1'])

    const update = calls.find((c) => c.query.includes('UPDATE story_clusters'))!
    expect(update.query).toContain('COALESCE(?, short_summary)')
  })

  const transport = () =>
    new GroqTransportError(Object.assign(new Error('Request timed out.'), { status: 503 }))

  it(`stops after ${MAX_CONSECUTIVE_FAILURES} consecutive transport failures and skips digests`, async () => {
    const ids = ['st-1', 'st-2', 'st-3', 'st-4', 'st-5']
    mockHomepageIds.mockResolvedValue(ids)
    withCandidates(ids.map((id) => row(id)))
    mockSummarizePair.mockRejectedValue(transport())

    const result = await generateSummaries(['st-1'])

    expect(mockSummarizePair).toHaveBeenCalledTimes(MAX_CONSECUTIVE_FAILURES)
    expect(result.stopReason).toBe(
      'stopped after 3 consecutive Groq request failures (last: HTTP 503)'
    )
    expect(mockSummarizeDigest).not.toHaveBeenCalled()
  })

  it('does not trip the breaker on unusable HTTP-200 replies', async () => {
    const ids = ['st-1', 'st-2', 'st-3', 'st-4', 'st-5']
    mockHomepageIds.mockResolvedValue(ids)
    withCandidates(ids.map((id) => row(id)))
    mockSummarizePair.mockResolvedValue(null)

    const result = await generateSummaries([])

    expect(mockSummarizePair).toHaveBeenCalledTimes(5)
    expect(result.summaryFailures).toBe(5)
    expect(result.stopReason).toBeUndefined()
  })

  it('resets the transport-failure count whenever Groq answers', async () => {
    const ids = ['st-1', 'st-2', 'st-3', 'st-4', 'st-5']
    mockHomepageIds.mockResolvedValue(ids)
    withCandidates(ids.map((id) => row(id)))
    mockSummarizePair
      .mockRejectedValueOnce(transport())
      .mockRejectedValueOnce(transport())
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(transport())
      .mockRejectedValueOnce(transport())

    await generateSummaries([])

    expect(mockSummarizePair).toHaveBeenCalledTimes(5)
  })

  it('gives digests the same transport breaker', async () => {
    const categories = ['A', 'B', 'C', 'D', 'E']
    const ids = categories.map((_, i) => `st-${i + 1}`)
    // Digests are written from the homepage's stories
    mockHomepageIds.mockResolvedValue(ids)
    withCandidates(ids.map((id, i) => row(id, { category: categories[i] })))
    mockSummarizeDigest.mockRejectedValue(transport())

    const result = await generateSummaries(ids)

    expect(mockSummarizeDigest).toHaveBeenCalledTimes(MAX_CONSECUTIVE_FAILURES)
    expect(result.digestFailures).toBe(MAX_CONSECUTIVE_FAILURES)
    expect(result.stopReason).toBe('stopped digests after 3 consecutive Groq request failures')
  })

  it('keeps going through unusable digests', async () => {
    const categories = ['A', 'B', 'C', 'D', 'E']
    const ids = categories.map((_, i) => `st-${i + 1}`)
    // Digests are written from the homepage's stories
    mockHomepageIds.mockResolvedValue(ids)
    withCandidates(ids.map((id, i) => row(id, { category: categories[i] })))
    mockSummarizeDigest.mockResolvedValue('Summary not available')

    const result = await generateSummaries(ids)

    expect(mockSummarizeDigest).toHaveBeenCalledTimes(6) // trending + 5 categories
    expect(result.digestFailures).toBe(6)
  })

  it('a batch-level 429 stops the pass with a limit reason, no auth status, and no digests', async () => {
    const { APIError } = jest.requireActual('groq-sdk/error') as typeof import('groq-sdk/error')
    const ids = ['st-1', 'st-2', 'st-3']
    mockHomepageIds.mockResolvedValue(ids)
    withCandidates(ids.map((id) => row(id)))
    mockSummarizePair.mockRejectedValue(
      APIError.generate(
        429,
        { error: { message: 'Rate limit reached', type: 'tokens', code: 'rate_limit_exceeded' } },
        undefined,
        {}
      )
    )

    const result = await generateSummaries(['st-1'])

    expect(mockSummarizePair).toHaveBeenCalledTimes(1)
    expect(result.stopReason).toBe(
      'Groq limit reached during story summaries (HTTP 429, code rate_limit_exceeded)'
    )
    expect(result.authStatus).toBeUndefined()
    expect(mockSummarizeDigest).not.toHaveBeenCalled()
  })

  it('asks for the bounded batch request options on digests', async () => {
    await generateSummaries(['st-1'])
    expect(mockSummarizeDigest.mock.calls[0][1]).toEqual({ fallbackOnLimit: false, batch: true })
  })
})
