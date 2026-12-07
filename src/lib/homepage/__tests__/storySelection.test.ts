import {
  RANK_CANDIDATE_LIMIT,
  STORY_LIMIT,
  STORY_WINDOW_HOURS,
  fetchHomepageCoverage,
  fetchHomepageSelection,
  fetchHomepageStoryIds,
  selectFromCandidates,
  type CandidateRow,
} from '../storySelection'

// The fake sql answers the two queries the selection issues: the anchor, then
// the window's stories with their member rows (the window filter is SQL's
// job, so the fake returns the rows a test hands it). Ranking, containment,
// the floor and the limit run in JS over those rows and are asserted here;
// the SQL text is recorded so its shape is too.
const T0 = '2026-11-29T12:00:00.000Z'
const hoursBefore = (h: number) => new Date(Date.parse(T0) - h * 3_600_000).toISOString()

interface FakeStory {
  id: string
  score?: number | null
  /** member ids; each from its own outlet unless `sources` says otherwise */
  members: string[]
  hours: number
  summary?: string | null
}

function candidate(s: FakeStory): CandidateRow {
  return {
    id: s.id,
    title: s.id,
    category: null,
    summary: s.summary ?? null,
    short_summary: null,
    severity_level: null,
    severity_label: null,
    score: s.score ?? null,
    image_urls: null,
    members: s.members.map((id) => ({
      id,
      source: `outlet-${id}`,
      title: `Headline ${id}`,
      published_at: hoursBefore(s.hours),
    })),
  }
}

function fakeSql(stories: FakeStory[], anchor: string | null = T0) {
  const queries: { text: string; values: unknown[] }[] = []
  const sql = jest.fn((strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('?')
    queries.push({ text, values })
    if (text.includes('max(last_seen_at)')) return Promise.resolve([{ last_updated: anchor }])
    return Promise.resolve(stories.map(candidate))
  })
  return { sql: sql as any, queries }
}

const many = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${i}`)

describe('storySelection', () => {
  it('returns nothing for an empty table without running the row query', async () => {
    const { sql, queries } = fakeSql([], null)
    expect(await fetchHomepageStoryIds(sql)).toEqual([])
    expect(queries).toHaveLength(1)
  })

  it('anchors the window on the newest story and ranks from one query', async () => {
    const { sql, queries } = fakeSql([{ id: 'st-1', members: ['a', 'b'], hours: 1 }])
    expect(await fetchHomepageStoryIds(sql)).toEqual(['st-1'])
    expect(queries).toHaveLength(2)
    expect(queries[1].values).toEqual([T0, STORY_WINDOW_HOURS, RANK_CANDIDATE_LIMIT])
  })

  it('returns member rows ordered newest first, never ordering by the stored score', async () => {
    const { sql, queries } = fakeSql([])
    await fetchHomepageSelection(sql)
    const text = queries[1].text
    expect(text).toContain("json_build_object('id', a.id, 'source', a.source, 'title', a.title")
    expect(text).toContain('ORDER BY a.published_at DESC, a.id')
    expect(text).not.toMatch(/ORDER BY\s+score/)
  })

  it('orders by the read-time rank: a stale story with a high stored score sinks', async () => {
    const { sql } = fakeSql([
      { id: 'st-stale', score: 9, members: many('s', 20), hours: 40 },
      { id: 'st-fresh', score: 2, members: many('f', 5), hours: 1 },
      { id: 'st-three', score: 2.4, members: many('p', 3), hours: 0.5 },
    ])
    expect(await fetchHomepageStoryIds(sql)).toEqual(['st-fresh', 'st-three', 'st-stale'])
  })

  it('never shows a card mostly contained in a higher-ranked card', async () => {
    const { sql } = fakeSql([
      { id: 'st-main', members: ['a', 'b', 'c', 'd', 'e', 'f'], hours: 1 },
      { id: 'st-fragment', members: ['a', 'b', 'c'], hours: 2 },
      { id: 'st-related', members: ['f', 'x', 'y'], hours: 1 },
    ])
    expect(await fetchHomepageStoryIds(sql)).toEqual(['st-main', 'st-related'])
  })

  it(`caps the selection at ${STORY_LIMIT}`, async () => {
    const stories: FakeStory[] = Array.from({ length: STORY_LIMIT + 15 }, (_, i) => ({
      id: `st-${String(i).padStart(3, '0')}`,
      members: many(`m${i}-`, 3 + (i % 7)),
      hours: 1 + i / 10,
    }))
    const rows = await fetchHomepageSelection(fakeSql(stories).sql)
    expect(rows).toHaveLength(STORY_LIMIT)
  })

  it('returns the rank, outlet count and newest counted article with each row', () => {
    const [row] = selectFromCandidates(
      [candidate({ id: 'st-1', members: ['a', 'b', 'c'], hours: 0 })],
      Date.parse(T0)
    )
    expect(row.rank_score).toBeCloseTo(Math.log(4), 10)
    expect(row.outlet_count).toBe(3)
    expect(row.newest_at).toBe(T0)
    expect(row).not.toHaveProperty('members')
  })

  it('measures coverage over exactly the selected stories', async () => {
    const { sql } = fakeSql([
      { id: 'st-1', members: ['a', 'b', 'c'], hours: 1, summary: 'Done.' },
      { id: 'st-2', members: ['d', 'e'], hours: 1, summary: '  ' },
      { id: 'st-3', members: ['f', 'g'], hours: 2, summary: null },
      // hidden by containment, so it does not count either way
      { id: 'st-dup', members: ['a', 'b'], hours: 3, summary: 'Done.' },
      // a single outlet never reaches the page
      { id: 'st-solo', members: ['z'], hours: 0, summary: 'Done.' },
    ])
    expect(await fetchHomepageCoverage(sql)).toEqual({ total: 3, summarized: 1 })
  })
})
