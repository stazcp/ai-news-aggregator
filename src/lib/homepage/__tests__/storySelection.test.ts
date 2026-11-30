import {
  STORY_LIMIT,
  STORY_WINDOW_HOURS,
  fetchHomepageCoverage,
  fetchHomepageSelection,
  fetchHomepageStoryIds,
} from '../storySelection'

// A tiny in-memory story_clusters: the fake sql answers the two queries the
// selection issues (anchor, then the windowed/ordered/limited rows) by
// applying the same rules in JS, and records the SQL so the ORDER BY clause
// itself is asserted too.
interface FakeStory {
  id: string
  score: number | null
  last_seen_at: string
  summary?: string | null
}

function fakeSql(stories: FakeStory[]) {
  const queries: { text: string; values: unknown[] }[] = []
  const sql = jest.fn((strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('?')
    queries.push({ text, values })
    if (text.includes('max(last_seen_at)')) {
      const max = stories.map((s) => s.last_seen_at).sort().pop() ?? null
      return Promise.resolve([{ last_updated: max }])
    }
    const [anchor, windowHours, limit] = values as [string, number, number]
    const floor = Date.parse(anchor) - windowHours * 3_600_000
    const rows = stories
      .filter((s) => Date.parse(s.last_seen_at) > floor)
      .sort(
        (a, b) =>
          (b.score ?? -Infinity) - (a.score ?? -Infinity) ||
          Date.parse(b.last_seen_at) - Date.parse(a.last_seen_at) ||
          (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
      )
      .slice(0, limit)
      .map((s) => ({ id: s.id, title: s.id, summary: s.summary ?? null, score: s.score }))
    return Promise.resolve(rows)
  })
  return { sql: sql as any, queries }
}

const T0 = '2026-11-29T12:00:00.000Z'
const hoursBefore = (h: number) => new Date(Date.parse(T0) - h * 3_600_000).toISOString()

describe('storySelection', () => {
  it('returns nothing for an empty table without running the row query', async () => {
    const { sql, queries } = fakeSql([])
    expect(await fetchHomepageStoryIds(sql)).toEqual([])
    expect(queries).toHaveLength(1)
  })

  it('anchors the window on the newest story, not the clock', async () => {
    const { sql, queries } = fakeSql([
      { id: 'st-1', score: 1, last_seen_at: T0 },
      { id: 'st-2', score: 9, last_seen_at: hoursBefore(STORY_WINDOW_HOURS + 1) },
      { id: 'st-3', score: 2, last_seen_at: hoursBefore(STORY_WINDOW_HOURS - 1) },
    ])
    expect(await fetchHomepageStoryIds(sql)).toEqual(['st-3', 'st-1'])
    expect(queries[1].values).toEqual([T0, STORY_WINDOW_HOURS, STORY_LIMIT])
  })

  it('orders by score, then recency, then id as the final tiebreak', async () => {
    const { sql, queries } = fakeSql([
      { id: 'st-b', score: 5, last_seen_at: T0 },
      { id: 'st-a', score: 5, last_seen_at: T0 },
      { id: 'st-c', score: 5, last_seen_at: hoursBefore(1) },
      { id: 'st-d', score: null, last_seen_at: T0 },
      { id: 'st-e', score: 7, last_seen_at: hoursBefore(2) },
    ])
    expect(await fetchHomepageStoryIds(sql)).toEqual(['st-e', 'st-a', 'st-b', 'st-c', 'st-d'])
    expect(queries[1].text).toContain('ORDER BY score DESC NULLS LAST, last_seen_at DESC, id')
  })

  it(`caps the selection at ${STORY_LIMIT}`, async () => {
    const many = Array.from({ length: STORY_LIMIT + 15 }, (_, i) => ({
      id: `st-${String(i).padStart(3, '0')}`,
      score: i,
      last_seen_at: T0,
    }))
    const { sql } = fakeSql(many)
    const rows = await fetchHomepageSelection(sql)
    expect(rows).toHaveLength(STORY_LIMIT)
    expect(rows[0].id).toBe(`st-0${STORY_LIMIT + 14}`)
  })

  it('measures coverage over exactly the selected stories', async () => {
    const { sql } = fakeSql([
      { id: 'st-1', score: 3, last_seen_at: T0, summary: 'Done.' },
      { id: 'st-2', score: 2, last_seen_at: T0, summary: '  ' },
      { id: 'st-3', score: 1, last_seen_at: T0, summary: null },
      { id: 'st-old', score: 9, last_seen_at: hoursBefore(100), summary: 'Done.' },
    ])
    expect(await fetchHomepageCoverage(sql)).toEqual({ total: 3, summarized: 1 })
  })
})
