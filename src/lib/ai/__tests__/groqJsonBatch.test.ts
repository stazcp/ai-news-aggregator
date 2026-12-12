// The judge/classifier request: the fast model, bounded batch options, no 429 loop.
const mockCreate = jest.fn()

jest.mock('groq-sdk', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => ({ chat: { completions: { create: mockCreate } } })),
}))
jest.mock('@/lib/cache', () => ({
  getCachedData: jest.fn().mockResolvedValue(null),
  setCachedData: jest.fn().mockResolvedValue(undefined),
}))

describe('fastJsonBatchCall', () => {
  const ORIGINAL_ENV = process.env
  beforeEach(() => {
    jest.resetModules()
    jest.clearAllMocks()
    process.env = { ...ORIGINAL_ENV, GROQ_API_KEY: 'test-key' }
    delete process.env.GROQ_MODEL_FAST
    jest.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    process.env = ORIGINAL_ENV
    jest.restoreAllMocks()
  })

  it('asks the fast model for JSON with the batch request options', async () => {
    mockCreate.mockResolvedValue({ choices: [{ message: { content: ' {"answers":[]} ' } }] })
    const { fastJsonBatchCall, BATCH_REQUEST_OPTIONS } = await import('../groq')
    expect(await fastJsonBatchCall('t', 'sys', 'user', 100)).toBe('{"answers":[]}')
    const [body, options] = mockCreate.mock.calls[0]
    expect(body).toMatchObject({ model: 'openai/gpt-oss-20b', response_format: { type: 'json_object' }, temperature: 0 })
    expect(options).toEqual(BATCH_REQUEST_OPTIONS)
  })

  it('throws a 429 at once instead of looping', async () => {
    mockCreate.mockRejectedValue(Object.assign(new Error('rate'), { status: 429 }))
    const { fastJsonBatchCall } = await import('../groq')
    await expect(fastJsonBatchCall('t', 's', 'u', 10)).rejects.toThrow('rate')
    expect(mockCreate).toHaveBeenCalledTimes(1)
  })
})

export {}
