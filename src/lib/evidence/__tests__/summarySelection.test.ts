import { generateSummaries } from '../storySummaries'
import { summarizeCategoryDigest, summarizeClusterWithShort } from '@/lib/ai/groq'
import { getSql } from '../db'

// The summary pass and the homepage share one selection (storySelection):
// here the REAL selection runs over a fake sql, so the pass must summarise
// exactly the cards the homepage shows, in its read-time rank order, never a
// card the containment rule hides; and the digests are written from the
// same cards in the same order.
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

const T0 = '2026-11-29T12:00:00.000Z'
const hoursBefore = (h: number) => new Date(Date.parse(T0) - h * 3_600_000).toISOString()

/** Members `ids`, each from its own outlet, published `hours` before T0. */
const members = (ids: string[], hours: number) =>
  ids.map((id) => ({
    id,
    source: `outlet-${id}`,
    title: `Headline ${id}`,
    published_at: hoursBefore(hours),
  }))

const candidates = [
  // Stored scores say st-stale first; the live rank says otherwise.
  { id: 'st-stale', score: 9, members: members(['s1', 's2', 's3', 's4'], 40) },
  { id: 'st-top', score: 1, members: members(['a', 'b', 'c', 'd'], 1) },
  { id: 'st-fragment', score: 5, members: members(['a', 'b'], 0.5) },
  { id: 'st-second', score: 2, members: members(['x', 'y', 'z'], 2) },
].map((c) => ({
  id: c.id,
  title: c.id,
  category: 'Technology',
  summary: null,
  short_summary: null,
  severity_level: null,
  severity_label: null,
  score: c.score,
  image_urls: null,
  members: c.members,
}))

describe('summary pass over the shared homepage selection', () => {
  const ORIGINAL_KEY = process.env.GROQ_API_KEY
  let summarizedIds: string[]

  beforeEach(() => {
    jest.clearAllMocks()
    jest.spyOn(console, 'log').mockImplementation(() => {})
    jest.spyOn(console, 'warn').mockImplementation(() => {})
    process.env.GROQ_API_KEY = 'test-key'
    summarizedIds = []
    const sql = jest.fn((strings: TemplateStringsArray, ...values: unknown[]) => {
      const query = strings.join('?')
      if (query.includes('max(last_seen_at)')) return Promise.resolve([{ last_updated: T0 }])
      if (query.includes('WITH cand AS')) return Promise.resolve(candidates)
      if (query.includes('AS member_count')) {
        const ids = values[0] as string[]
        return Promise.resolve(
          ids.map((id) => ({
            id,
            score: 0,
            summary: null,
            summary_article_count: null,
            category: 'Technology',
            member_count: 2,
          }))
        )
      }
      if (query.includes('WHERE ca.cluster_id =')) {
        summarizedIds.push(values[0] as string)
        return Promise.resolve([
          {
            id: `${values[0]}-m`,
            title: 'Headline',
            body: 'Body.',
            url: 'https://example.com/x',
            published_at: T0,
            source: 'reuters',
            raw_json: null,
          },
        ])
      }
      if (query.includes('SELECT id, title, summary FROM story_clusters')) {
        // Returned in a scrambled order: the pass must restore rank order
        return Promise.resolve(
          [...(values[0] as string[])].reverse().map((id) => ({ id, title: id, summary: null }))
        )
      }
      return Promise.resolve([])
    })
    mockGetSql.mockReturnValue(sql as any)
    mockSummarizePair.mockResolvedValue({
      long: 'A long paragraph about the story. It has several sentences.',
      short: 'One line.',
    })
    mockSummarizeDigest.mockResolvedValue(JSON.stringify({ lede: 'Lede.', takeaways: [] }))
  })

  afterEach(() => {
    jest.restoreAllMocks()
    if (ORIGINAL_KEY === undefined) delete process.env.GROQ_API_KEY
    else process.env.GROQ_API_KEY = ORIGINAL_KEY
  })

  it('summarises the homepage cards in read-time rank order and skips hidden repeats', async () => {
    const result = await generateSummaries([])
    expect(summarizedIds).toEqual(['st-top', 'st-second', 'st-stale'])
    expect(summarizedIds).not.toContain('st-fragment')
    expect(result.summariesGenerated).toBe(3)
  })

  it('writes the digests from the same cards in the same order, never a hidden one', async () => {
    await generateSummaries(['st-fragment'])
    const trendingNotes = mockSummarizeDigest.mock.calls[0][0]
    expect(trendingNotes.split('\n').map((line) => line.slice(2))).toEqual([
      'st-top',
      'st-second',
      'st-stale',
    ])
  })
})
