import {
  HomepageFetchError,
  MAX_RETRY_AFTER_MS,
  MAX_UNAVAILABLE_RETRIES,
  homepageRetry,
  homepageRetryDelay,
  parseRetryAfter,
} from '../useHomepageData'

describe('useHomepageData retry policy', () => {
  it('parses Retry-After seconds and caps the wait at 15 s', () => {
    expect(parseRetryAfter('10')).toBe(10_000)
    expect(parseRetryAfter('60')).toBe(MAX_RETRY_AFTER_MS)
    expect(parseRetryAfter('3600')).toBe(MAX_RETRY_AFTER_MS)
    expect(MAX_RETRY_AFTER_MS).toBe(15_000)
    expect(parseRetryAfter(null)).toBeUndefined()
    expect(parseRetryAfter('soon')).toBeUndefined()
    expect(parseRetryAfter('-5')).toBeUndefined()
  })

  it('waits Retry-After on a 503 and retries a bounded number of times', () => {
    const unavailable = new HomepageFetchError(503, 10_000)
    expect(homepageRetryDelay(0, unavailable)).toBe(10_000)
    expect(MAX_UNAVAILABLE_RETRIES).toBe(3)
    expect(homepageRetry(MAX_UNAVAILABLE_RETRIES - 1, unavailable)).toBe(true)
    expect(homepageRetry(MAX_UNAVAILABLE_RETRIES, unavailable)).toBe(false)
  })

  it('a 503 without Retry-After backs off exponentially, never past the cap', () => {
    const unavailable = new HomepageFetchError(503)
    expect(homepageRetryDelay(0, unavailable)).toBe(1000)
    expect(homepageRetryDelay(10, unavailable)).toBe(MAX_RETRY_AFTER_MS)
  })

  it('never retries other 4xx; retries network errors 3 times', () => {
    expect(homepageRetry(0, new HomepageFetchError(404))).toBe(false)
    expect(homepageRetry(2, new Error('network'))).toBe(true)
    expect(homepageRetry(3, new Error('network'))).toBe(false)
  })
})
