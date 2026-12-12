import {
  CLASSIFY_STORIES_PER_CALL,
  STORY_TOPICS,
  buildClassifyPrompt,
  classifyStories,
  parseClassifyReply,
} from '../storyClassifier'

beforeEach(() => jest.spyOn(console, 'warn').mockImplementation(() => {}))
afterEach(() => jest.restoreAllMocks())

describe('storyClassifier', () => {
  it('offers the site topic list and the four kinds', () => {
    const text = buildClassifyPrompt([{ id: 'st-1', headlines: ['Giants beat Eagles'] }])
    for (const topic of STORY_TOPICS) expect(text).toContain(`"${topic}"`)
    expect(text).toContain('"newscast-roundup"')
    expect(text).toContain('Story 1\n  - "Giants beat Eagles"')
  })

  it('parses valid entries and drops invalid kinds; an unknown category becomes null', () => {
    const text = JSON.stringify({
      stories: [
        { story: 1, category: 'sports', kind: 'sports' },
        { story: 2, category: 'Gardening', kind: 'news' },
        { story: 3, category: 'World', kind: 'opinion' },
      ],
    })
    const out = parseClassifyReply(text, ['a', 'b', 'c'])
    expect(out.get('a')).toEqual({ category: 'Sports', kind: 'sports' })
    expect(out.get('b')).toEqual({ category: null, kind: 'news' })
    expect(out.has('c')).toBe(false)
    expect(parseClassifyReply('nope', ['a']).size).toBe(0)
  })

  it(`sends ${CLASSIFY_STORIES_PER_CALL} stories per call up to the ceiling`, async () => {
    const call = jest.fn(async (_s: string, user: string) => {
      const n = (user.match(/^Story \d+$/gm) ?? []).length
      return JSON.stringify({ stories: Array.from({ length: n }, (_, i) => ({ story: i + 1, category: 'World', kind: 'news' })) })
    })
    const stories = Array.from({ length: 100 }, (_, i) => ({ id: `st-${i}`, headlines: [`H ${i}`] }))
    const { results, stats } = await classifyStories(stories, { call, maxCalls: 3 })
    expect(call).toHaveBeenCalledTimes(3)
    expect(results.size).toBe(90)
    expect(stats).toMatchObject({ calls: 3, classified: 90, skipped: 10 })
  })

  it('leaves stories unclassified on a failure, never throwing', async () => {
    const { results, stats } = await classifyStories([{ id: 'a', headlines: ['x'] }], {
      call: async () => {
        throw Object.assign(new Error('denied'), { status: 401 })
      },
    })
    expect(results.size).toBe(0)
    expect(stats).toMatchObject({ failures: 1, skipped: 1, stopped: 'auth' })
  })

  it('stops calling after a transport failure (timeout / 5xx / connection)', async () => {
    const call = jest.fn(async () => {
      throw Object.assign(new Error('service unavailable'), { status: 503 })
    })
    const stories = Array.from({ length: 100 }, (_, i) => ({ id: `st-${i}`, headlines: [`H ${i}`] }))
    const { stats } = await classifyStories(stories, { call, maxCalls: 3 })
    expect(call).toHaveBeenCalledTimes(1)
    expect(stats).toMatchObject({ failures: 1, skipped: 100, stopped: 'transport' })
  })
})
