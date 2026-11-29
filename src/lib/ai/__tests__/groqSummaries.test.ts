// Imports the real groq module (SDK mocked) to assert what reaches Groq on the
// summary paths: low reasoning effort, capped prompt input, and the combined
// long + short batch call.

const mockCreate = jest.fn()

jest.mock('groq-sdk', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => ({
    chat: { completions: { create: mockCreate } },
  })),
}))

jest.mock('@/lib/cache', () => ({
  getCachedData: jest.fn().mockResolvedValue(null),
  setCachedData: jest.fn().mockResolvedValue(undefined),
}))

import type { Article } from '@/types'

function article(i: number, body = 'x'.repeat(1000)): Article {
  return {
    id: `a${i}`,
    title: `Title ${i}`,
    description: body,
    content: body,
    url: `https://example.com/${i}`,
    urlToImage: '',
    publishedAt: '2026-11-21T08:00:00.000Z',
    source: { name: `Source ${i}`, url: '' },
    category: '',
  }
}

describe('Groq summary calls', () => {
  const ORIGINAL_ENV = process.env

  beforeEach(() => {
    jest.resetModules()
    jest.clearAllMocks()
    process.env = { ...ORIGINAL_ENV, GROQ_API_KEY: 'test-key' }
    delete process.env.GROQ_MODEL_QUALITY
    jest.spyOn(console, 'warn').mockImplementation(() => {})
    jest.spyOn(console, 'error').mockImplementation(() => {})
    jest.spyOn(console, 'log').mockImplementation(() => {})
  })

  afterEach(() => {
    process.env = ORIGINAL_ENV
    jest.restoreAllMocks()
  })

  function reply(content: string) {
    mockCreate.mockResolvedValue({ choices: [{ message: { content } }] })
  }

  it('asks gpt-oss for low reasoning effort on every summary path', async () => {
    reply('A summary.')
    const groq = await import('../groq')
    await groq.summarizeArticle('some article text')
    await groq.summarizeCluster([article(1)], 'short')
    await groq.summarizeCategoryDigest('- note')
    reply(JSON.stringify({ long: 'Long.', short: 'Short.' }))
    await groq.summarizeClusterWithShort([article(1)])

    expect(mockCreate).toHaveBeenCalledTimes(4)
    for (const [params] of mockCreate.mock.calls) {
      expect(params.reasoning_effort).toBe('low')
    }
  })

  it('omits reasoning_effort for a non-gpt-oss model override', async () => {
    process.env.GROQ_MODEL_QUALITY = 'qwen/qwen3-32b'
    reply('A summary.')
    const { summarizeArticle } = await import('../groq')
    await summarizeArticle('some article text')

    expect(mockCreate.mock.calls[0][0]).not.toHaveProperty('reasoning_effort')
  })

  it('caps cluster prompt input at 8 articles and 400 chars per field', async () => {
    reply('A summary.')
    const { summarizeCluster, CLUSTER_PROMPT_ARTICLE_CAP, CLUSTER_PROMPT_CHARS } = await import(
      '../groq'
    )
    await summarizeCluster(
      Array.from({ length: 20 }, (_, i) => article(i)),
      'long'
    )

    const prompt: string = mockCreate.mock.calls[0][0].messages[1].content
    expect(CLUSTER_PROMPT_ARTICLE_CAP).toBe(8)
    expect(prompt.match(/^Source: /gm)).toHaveLength(8)
    expect(prompt).not.toContain('Title 8')
    expect(prompt).not.toContain('x'.repeat(CLUSTER_PROMPT_CHARS + 1))
    expect(prompt).toContain('x'.repeat(CLUSTER_PROMPT_CHARS))
  })

  it('skipCache neither reads nor writes the article-id cluster cache', async () => {
    reply('A summary.')
    const cache = await import('@/lib/cache')
    const { summarizeCluster } = await import('../groq')
    await summarizeCluster([article(1)], 'long', { skipCache: true })
    expect(cache.getCachedData).not.toHaveBeenCalled()
    expect(cache.setCachedData).not.toHaveBeenCalled()

    await summarizeCluster([article(1)], 'long')
    expect(cache.getCachedData).toHaveBeenCalledWith('cluster-summary-v2-a1')
    expect(cache.setCachedData).toHaveBeenCalledWith('cluster-summary-v2-a1', 'A summary.', 3600)
  })

  it('lets the batch job pass larger prompt caps than the live default', async () => {
    const { buildClusterPromptSources } = await import('../groq')
    const articles = Array.from({ length: 20 }, (_, i) => article(i))

    const live = buildClusterPromptSources(articles)
    expect(live.match(/^Source: /gm)).toHaveLength(8)
    expect(live).not.toContain('x'.repeat(401))

    const batch = buildClusterPromptSources(articles, { articles: 12, chars: 700 })
    expect(batch.match(/^Source: /gm)).toHaveLength(12)
    expect(batch).toContain('x'.repeat(700))
    expect(batch).not.toContain('x'.repeat(701))
  })

  it('returns long and short summaries from one JSON call', async () => {
    reply(
      JSON.stringify({
        long: 'Chips slid. Rules tightened.',
        short: 'Export rules tightened on chips. Extra sentence.',
      })
    )
    const { summarizeClusterWithShort } = await import('../groq')
    const pair = await summarizeClusterWithShort([article(1)])

    expect(mockCreate).toHaveBeenCalledTimes(1)
    expect(mockCreate.mock.calls[0][0].response_format).toEqual({
      type: 'json_object',
    })
    expect(pair).toEqual({
      long: 'Chips slid. Rules tightened.',
      short: 'Export rules tightened on chips. Extra sentence.',
    })
  })

  it('returns null for an unusable reply and rethrows rate limits', async () => {
    reply('{"long": "Truncated')
    const groq = await import('../groq')
    await expect(groq.summarizeClusterWithShort([article(1)])).resolves.toBeNull()

    mockCreate.mockRejectedValue(Object.assign(new Error('rate_limit_exceeded'), { status: 429 }))
    process.env.GROQ_RETRY_MAX = '0'
    jest.resetModules()
    const fresh = await import('../groq')
    await expect(fresh.summarizeClusterWithShort([article(1)])).rejects.toThrow('rate_limit')
  })
})

describe('parseClusterSummaryPair', () => {
  it('does not re-split the short sentence at an abbreviation', async () => {
    const { parseClusterSummaryPair } = await import('../groq')
    const pair = (short: string) =>
      parseClusterSummaryPair(JSON.stringify({ long: 'Long text.', short }))?.short
    expect(pair('The U.S. Senate passed a bill on chip export controls.')).toBe(
      'The U.S. Senate passed a bill on chip export controls.'
    )
    expect(pair('Gov. Newsom signed the wildfire funding bill into law.')).toBe(
      'Gov. Newsom signed the wildfire funding bill into law.'
    )
  })

  it('stores NULL for a stub short and clips an overlong one at a word boundary', async () => {
    const { parseClusterSummaryPair } = await import('../groq')
    const pair = (short: string) =>
      parseClusterSummaryPair(JSON.stringify({ long: 'Long text.', short }))?.short
    expect(pair('Rep.')).toBeNull()
    expect(pair('The U.S.')).toBeNull()
    const clipped = pair(`${'word '.repeat(80)}end.`)!
    expect(clipped.length).toBeLessThanOrEqual(240)
    expect(clipped).toMatch(/word…$/)
  })

  it('keeps the long form when short is missing', async () => {
    const { parseClusterSummaryPair } = await import('../groq')
    expect(parseClusterSummaryPair(JSON.stringify({ long: 'Long text.' }))).toEqual({
      long: 'Long text.',
      short: null,
    })
    expect(parseClusterSummaryPair(JSON.stringify({ short: 'Only short.' }))).toBeNull()
    expect(parseClusterSummaryPair(undefined)).toBeNull()
  })
})
