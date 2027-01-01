import { useQuery } from '@tanstack/react-query'
import type { FrontPage } from '@/lib/homepage/frontPage'

/** A copy older than this is refreshed when the page opens, and while it stays open. */
export const FRONT_PAGE_FRESH_MS = 10 * 60 * 1000

/** Longest wait between retries a 503's Retry-After can ask for. */
export const MAX_RETRY_AFTER_MS = 15_000
/** Retries of a 503 before giving up (each waits Retry-After, capped). */
export const MAX_UNAVAILABLE_RETRIES = 3

export class HomepageFetchError extends Error {
  constructor(
    readonly status: number,
    /** Retry-After in ms, capped at MAX_RETRY_AFTER_MS; undefined when absent or invalid. */
    readonly retryAfterMs?: number
  ) {
    super(`Failed to fetch homepage data: ${status}`)
    this.name = 'HomepageFetchError'
  }
}

/** Retry-After in seconds (the only form the API sends) to ms, capped. */
export function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined
  const seconds = Number(value)
  if (!Number.isFinite(seconds) || seconds < 0) return undefined
  return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS)
}

export function useHomepageData(initial?: FrontPage) {
  return useQuery({
    queryKey: ['homepage-data'],
    queryFn: async (): Promise<FrontPage> => {
      const response = await fetch('/api/homepage')
      if (!response.ok) {
        throw new HomepageFetchError(
          response.status,
          parseRetryAfter(response.headers.get('Retry-After'))
        )
      }
      return response.json()
    },
    // The prebuilt page can be hours old after a quiet spell: dating it by when
    // it was built is what makes an old one refresh on open.
    ...(initial && { initialData: initial, initialDataUpdatedAt: initial.generatedAt }),
    staleTime: FRONT_PAGE_FRESH_MS,
    refetchInterval: FRONT_PAGE_FRESH_MS,
    refetchOnWindowFocus: true,

    // The provider's default notifies only on data/error/isLoading, which would
    // hide the not-ready line (failureReason) and whether a refresh is running.
    notifyOnChangeProps: ['data', 'error', 'isLoading', 'isFetching', 'failureReason'],
    retry: homepageRetry,
    retryDelay: homepageRetryDelay,
  })
}

/** 503s retry per Retry-After (bounded); other 4xx never; the rest 3 times. */
export function homepageRetry(failureCount: number, error: unknown): boolean {
  if (error instanceof HomepageFetchError) {
    if (error.status === 503) return failureCount < MAX_UNAVAILABLE_RETRIES
    if (error.status >= 400 && error.status < 500) return false
  }
  return failureCount < 3
}

export function homepageRetryDelay(attemptIndex: number, error: unknown): number {
  if (error instanceof HomepageFetchError && error.status === 503) {
    return error.retryAfterMs ?? Math.min(1000 * 2 ** attemptIndex, MAX_RETRY_AFTER_MS)
  }
  return Math.min(1000 * 2 ** attemptIndex, 30000)
}
