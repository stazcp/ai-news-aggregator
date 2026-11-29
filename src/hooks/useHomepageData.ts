import { useQuery } from '@tanstack/react-query'
import { HomepageData as BaseHomepageData } from '@/lib/homepage/homepageGenerator'

export interface HomepageData extends BaseHomepageData {
  fromCache: boolean
  cacheAge?: number
}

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

export function useHomepageData(initialData?: HomepageData) {
  return useQuery({
    queryKey: ['homepage-data'],
    queryFn: async (): Promise<HomepageData> => {
      console.log('🔄 Fetching homepage data from API...')

      const response = await fetch('/api/homepage')

      if (!response.ok) {
        throw new HomepageFetchError(
          response.status,
          parseRetryAfter(response.headers.get('Retry-After'))
        )
      }

      const data = await response.json()
      console.log(
        `✅ Homepage data fetched (fromCache: ${data.fromCache}, cacheAge: ${data.cacheAge}min)`
      )

      return data
    },

    // Use initial data from SSR if available
    ...(initialData && { initialData, initialDataUpdatedAt: Date.now() }),

    // Cache for 10 minutes, but show stale data immediately
    staleTime: 10 * 60 * 1000, // 10 minutes - data is fresh for 10 min
    gcTime: 60 * 60 * 1000, // 1 hour - keep in memory for 1 hour

    // Show cached data first, only refetch if stale
    // refetchOnMount: true, // Only refetch if data is stale
    refetchOnWindowFocus: false, // Don't refetch on window focus to avoid constant updates
    refetchOnReconnect: true, // Refresh when internet reconnects
    // Custom background refetch logic based on data age
    refetchInterval: (query) => {
      const data = query.state.data
      if (!data?.lastUpdated) return false

      const lastUpdate = new Date(data.lastUpdated)
      const hoursSinceUpdate = (Date.now() - lastUpdate.getTime()) / (1000 * 60 * 60)

      // If data is older than 12 hours, check every 30 minutes for updates
      if (hoursSinceUpdate > 12) {
        console.log(`📅 Data is ${hoursSinceUpdate.toFixed(1)} hours old, polling for updates`)
        return 30 * 60 * 1000 // 30 minutes
      }

      // If data is older than 6 hours, check every hour
      if (hoursSinceUpdate > 6) {
        console.log(`📅 Data is ${hoursSinceUpdate.toFixed(1)} hours old, checking occasionally`)
        return 60 * 60 * 1000 // 1 hour
      }

      // Data is fresh, no need to poll
      return false
    },

    // The provider's default notifies only on data/error/isLoading, which would
    // hide the not-ready line (failureReason) and the refetch indicator.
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
