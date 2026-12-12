import { classifyHomepageStories } from '../storyClassification'
import { fetchHomepageSelection } from '@/lib/homepage/storySelection'

jest.mock('@/lib/homepage/storySelection', () => ({ fetchHomepageSelection: jest.fn() }))
const mockSelection = fetchHomepageSelection as jest.MockedFunction<typeof fetchHomepageSelection>

const row = (id: string, extra: Record<string, unknown> = {}) =>
  ({
    id,
    title: `Title ${id}`,
    category: 'World News',
    summary: null,
    severity_level: null,
    severity_label: null,
    score: null,
    image_urls: null,
    kind: null,
    headlines: [`Headline ${id}`],
    ...extra,
  }) as any

function fakeSql(hasColumn: boolean) {
  const queries: { text: string; values: unknown[] }[] = []
  const sql = jest.fn((strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('?')
    queries.push({ text, values })
    if (text.includes('information_schema.columns')) return Promise.resolve([{ ok: hasColumn }])
    return Promise.resolve([])
  })
  return { sql: sql as any, queries }
}

const answer = (user: string) => {
  const n = (user.match(/^Story \d+$/gm) ?? []).length
  return JSON.stringify({
    stories: Array.from({ length: n }, (_, i) => ({ story: i + 1, category: 'Sports', kind: 'sports' })),
  })
}

afterEach(() => jest.clearAllMocks())

describe('classifyHomepageStories', () => {
  it('calls nothing and writes nothing before migration 007', async () => {
    const { sql, queries } = fakeSql(false)
    const call = jest.fn()
    const stats = await classifyHomepageStories(sql, { newStoryIds: [], call })
    expect(stats.skippedReason).toBe('migration 007 not applied')
    expect(call).not.toHaveBeenCalled()
    expect(queries).toHaveLength(1)
  })

  it('classifies only unclassified homepage stories, new ones first, in one UPDATE', async () => {
    mockSelection.mockResolvedValue([
      row('st-1'),
      row('st-2', { kind: 'news' }),
      row('st-3', { category: 'Other' }),
      row('st-4'),
    ])
    const { sql, queries } = fakeSql(true)
    const call = jest.fn(async (_s: string, user: string) => answer(user))
    const stats = await classifyHomepageStories(sql, { newStoryIds: ['st-4'], call })
    expect(stats).toMatchObject({ calls: 1, classified: 3 })
    // new first, then the generic category, then the rest; st-2 already classified
    const prompt = call.mock.calls[0][1] as string
    expect(prompt.indexOf('Headline st-4')).toBeLessThan(prompt.indexOf('Headline st-3'))
    expect(prompt.indexOf('Headline st-3')).toBeLessThan(prompt.indexOf('Headline st-1'))
    expect(prompt).not.toContain('Headline st-2')
    const updates = queries.filter((q) => q.text.includes('UPDATE story_clusters'))
    expect(updates).toHaveLength(1)
    expect(updates[0].values).toEqual([['st-4', 'st-3', 'st-1'], ['Sports', 'Sports', 'Sports'], ['sports', 'sports', 'sports']])
  })

  it('writes nothing when the call fails', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {})
    mockSelection.mockResolvedValue([row('st-1')])
    const { sql, queries } = fakeSql(true)
    const stats = await classifyHomepageStories(sql, {
      newStoryIds: [],
      call: async () => {
        throw new Error('timeout')
      },
    })
    expect(stats.failures).toBe(1)
    expect(queries.some((q) => q.text.includes('UPDATE'))).toBe(false)
  })
})
