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
    await groq.summarizeCluster([article(1)], 'short')
    await groq.summarizeCategoryDigest('- note')
    reply(JSON.stringify({ long: 'Long.', short: 'Short.' }))
    await groq.summarizeClusterWithShort([article(1)])

    expect(mockCreate).toHaveBeenCalledTimes(3)
    for (const [params] of mockCreate.mock.calls) {
      expect(params.reasoning_effort).toBe('low')
    }
  })

  it('omits reasoning_effort for a non-gpt-oss model override', async () => {
    process.env.GROQ_MODEL_QUALITY = 'qwen/qwen3-32b'
    reply('A summary.')
    const { summarizeCategoryDigest } = await import('../groq')
    await summarizeCategoryDigest('- note')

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

  it('bounds batch calls with a 20 s timeout and one SDK retry', async () => {
    reply(JSON.stringify({ long: 'Long.', short: 'Short.' }))
    const groq = await import('../groq')
    await groq.summarizeClusterWithShort([article(1)])
    await groq.summarizeCategoryDigest('- note', { batch: true })
    await groq.summarizeCategoryDigest('- note')
    expect(mockCreate.mock.calls[0][1]).toEqual({ timeout: 20_000, maxRetries: 1 })
    expect(mockCreate.mock.calls[1][1]).toEqual({ timeout: 20_000, maxRetries: 1 })
    expect(mockCreate.mock.calls[2][1]).toBeUndefined()
  })

  const serverError = () =>
    Object.assign(new Error('x'.repeat(500)), {
      status: 503,
      code: 'service_unavailable',
      headers: { authorization: 'Bearer gsk_secret', 'set-cookie': 'c' },
      error: { code: 'service_unavailable', body: 'gsk_secret' },
    })

  it('summarizeClusterWithShort throws GroqTransportError for a failed request, null for an unusable reply', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {})
    jest.spyOn(console, 'error').mockImplementation(() => {})
    const { GroqTransportError } = await import('../groqErrors')
    mockCreate.mockRejectedValue(serverError())
    const groq = await import('../groq')
    const err = await groq.summarizeClusterWithShort([article(1)]).catch((e) => e)
    expect(err).toBeInstanceOf(GroqTransportError)
    expect(err).toMatchObject({ status: 503, code: 'service_unavailable' })

    reply('not json')
    await expect(groq.summarizeClusterWithShort([article(1)])).resolves.toBeNull()
  })

  it('summarizeCategoryDigest throws GroqTransportError only on the batch path', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {})
    jest.spyOn(console, 'error').mockImplementation(() => {})
    const { GroqTransportError } = await import('../groqErrors')
    mockCreate.mockRejectedValue(serverError())
    const groq = await import('../groq')
    await expect(groq.summarizeCategoryDigest('- note', { batch: true })).rejects.toBeInstanceOf(
      GroqTransportError
    )
    await expect(groq.summarizeCategoryDigest('- note')).resolves.toBe('Summary not available')
  })

  it('logs only status, code and a 200-char message, never the error object or headers', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
    const error = jest.spyOn(console, 'error').mockImplementation(() => {})
    mockCreate.mockRejectedValue(serverError())
    const groq = await import('../groq')
    await groq.summarizeCategoryDigest('- note')
    await groq.summarizeCluster([article(1)], 'short')
    await groq.summarizeClusterWithShort([article(1)]).catch(() => {})

    const logged = [...warn.mock.calls, ...error.mock.calls]
    expect(logged.length).toBeGreaterThan(0)
    for (const args of logged) {
      for (const arg of args) {
        expect(arg).not.toBeInstanceOf(Error)
        const text = typeof arg === 'string' ? arg : JSON.stringify(arg)
        expect(text).not.toContain('gsk_secret')
        expect(text).not.toContain('set-cookie')
        if (arg && typeof arg === 'object') {
          expect(Object.keys(arg).every((k) => ['status', 'code', 'message'].includes(k))).toBe(true)
          expect(String((arg as { message?: string }).message ?? '').length).toBeLessThanOrEqual(200)
        }
      }
    }
  })

  it.each([401, 403])('summarizeCategoryDigest rethrows HTTP %i', async (status) => {
    jest.spyOn(console, 'warn').mockImplementation(() => {})
    mockCreate.mockRejectedValue(Object.assign(new Error('Invalid API Key'), { status }))
    const groq = await import('../groq')
    await expect(groq.summarizeCategoryDigest('- note')).rejects.toMatchObject({ status })
  })

  it.each([401, 403])('rethrows a rejected key (HTTP %i) instead of returning null', async (status) => {
    jest.spyOn(console, 'warn').mockImplementation(() => {})
    mockCreate.mockRejectedValue(Object.assign(new Error('Invalid API Key'), { status }))
    const groq = await import('../groq')
    await expect(groq.summarizeClusterWithShort([article(1)])).rejects.toMatchObject({ status })
  })
})

describe('batch error classification (real groq-sdk error shapes)', () => {
  const ORIGINAL_ENV = process.env
  // The SDK's own factory: the parsed body lands at err.error, so the code is
  // at err.error.error.code — the shape groqErrorCode must read.
  const { APIError } = jest.requireActual('groq-sdk/error') as typeof import('groq-sdk/error')
  const sdkError = (status: number, code: string, message: string) =>
    APIError.generate(status, { error: { message, type: 'invalid_request_error', code } }, undefined, {
      'x-request-id': 'req_1',
    })

  beforeEach(() => {
    jest.resetModules()
    jest.clearAllMocks()
    // groqCall's own 429 loop would retry 3 times here if the batch path used it.
    process.env = { ...ORIGINAL_ENV, GROQ_API_KEY: 'test-key', GROQ_RETRY_MAX: '3', GROQ_RETRY_BASE_MS: '1' }
    jest.spyOn(console, 'warn').mockImplementation(() => {})
    jest.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    process.env = ORIGINAL_ENV
    jest.restoreAllMocks()
  })

  it('a batch 429 makes one attempt and rethrows as a rate limit, not auth or transport', async () => {
    const err = sdkError(429, 'rate_limit_exceeded', 'Rate limit reached for model')
    mockCreate.mockRejectedValue(err)
    const groq = await import('../groq')
    const { groqErrorCode, isGroqRateLimitError, isGroqAuthError, GroqTransportError } =
      await import('../groqErrors')

    const thrown = await groq.summarizeClusterWithShort([article(1)]).catch((e) => e)
    expect(mockCreate).toHaveBeenCalledTimes(1)
    expect(thrown).toBe(err)
    expect(thrown).not.toBeInstanceOf(GroqTransportError)
    expect(groqErrorCode(thrown)).toBe('rate_limit_exceeded')
    expect(isGroqRateLimitError(thrown)).toBe(true)
    expect(isGroqAuthError(thrown)).toBe(false)

    mockCreate.mockClear()
    await expect(groq.summarizeCategoryDigest('- note', { batch: true })).rejects.toBe(err)
    expect(mockCreate).toHaveBeenCalledTimes(1)
  })

  it('the live path still retries a real 429 in groqCall', async () => {
    mockCreate.mockRejectedValue(sdkError(429, 'rate_limit_exceeded', 'Rate limit reached'))
    const groq = await import('../groq')
    await expect(groq.summarizeCategoryDigest('- note', { fallbackOnLimit: false })).rejects.toMatchObject({
      status: 429,
    })
    expect(mockCreate).toHaveBeenCalledTimes(4)
  })

  it('a 400 json_validate_failed quoting "1,429" is an unusable reply, never a limit', async () => {
    const err = sdkError(
      400,
      'json_validate_failed',
      'Failed to generate JSON. failed_generation: {"long": "Shares fell 1,429 points'
    )
    mockCreate.mockRejectedValue(err)
    const groq = await import('../groq')
    const { isGroqRateLimitError, isGroqTransportFailure } = await import('../groqErrors')

    expect(isGroqRateLimitError(err)).toBe(false)
    expect(isGroqTransportFailure(err)).toBe(false)
    await expect(groq.summarizeClusterWithShort([article(1)])).resolves.toBeNull()
    expect(mockCreate).toHaveBeenCalledTimes(1)
    await expect(groq.summarizeCategoryDigest('- note', { batch: true })).resolves.toBe(
      'Summary not available'
    )
  })

  it('classifies no status, 408 and 5xx as transport', async () => {
    const { isGroqTransportFailure } = await import('../groqErrors')
    const { APIConnectionTimeoutError } = jest.requireActual('groq-sdk/error') as typeof import('groq-sdk/error')
    expect(isGroqTransportFailure(new APIConnectionTimeoutError())).toBe(true)
    expect(isGroqTransportFailure(sdkError(408, 'timeout', 'Request timeout'))).toBe(true)
    expect(isGroqTransportFailure(sdkError(503, 'service_unavailable', 'Unavailable'))).toBe(true)
    expect(isGroqTransportFailure(sdkError(404, 'model_not_found', 'No model'))).toBe(false)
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
