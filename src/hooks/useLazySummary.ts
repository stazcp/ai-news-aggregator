import { useCallback, useEffect, useMemo, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { matchesTopic } from '@/lib/topics'
import { useIntersectionObserver } from '@/hooks/useIntersectionObserver'
import { StoryCluster } from '@/types'
import { useQuery } from '@tanstack/react-query'
import {
  CATEGORY_ID_PATTERN,
  CLUSTER_ID_PATTERN,
  MAX_CLUSTER_MEMBER_COUNT,
  getClusterSummaryId,
} from '@/lib/ai/summaryCache'
import { ENV_DEFAULTS } from '@/lib/config/env'

// Statuses that mean "no summary right now" rather than a failed generation:
// no error badge, but the query stays in error so a remount refetches.
const QUIET_STATUSES = new Set([400, 404, 429, 503])
const MAX_AUTO_RETRY_AFTER_SECONDS = 5

export class SummaryRequestError extends Error {
  readonly status: number
  /** Seconds from the Retry-After header, or null. */
  readonly retryAfter: number | null

  constructor(status: number, retryAfter: number | null) {
    super(QUIET_STATUSES.has(status) ? 'Summary not available right now' : 'Failed to fetch summary')
    this.name = 'SummaryRequestError'
    this.status = status
    this.retryAfter = retryAfter
  }

  get quiet(): boolean {
    return QUIET_STATUSES.has(this.status)
  }
}

function parseRetryAfter(response: Response): number | null {
  const raw = response.headers?.get?.('Retry-After')
  if (!raw || !/^\d+$/.test(raw.trim())) return null
  return Number(raw.trim())
}

/** One automatic retry, only for a quiet error whose Retry-After is at most 5s. */
export function shouldAutoRetrySummary(failureCount: number, error: unknown): boolean {
  return (
    failureCount < 1 &&
    error instanceof SummaryRequestError &&
    error.quiet &&
    error.retryAfter !== null &&
    error.retryAfter <= MAX_AUTO_RETRY_AFTER_SECONDS
  )
}

type SummarizeRequestBody =
  | { kind: 'cluster'; id: string; n: number }
  | { kind: 'category'; topic: string; id: string }

interface UseLazySummaryArgs {
  articleId?: string
  content?: string
  cluster?: StoryCluster
  eager?: boolean
  variant?: 'article' | 'cluster'
  mode?: 'auto' | 'manual'
  purpose?: 'article' | 'cluster' | 'category'
  disabled?: boolean
  /** Category requests only: '' for the whole-day view, else the topic name. */
  topic?: string
  /**
   * Server-provided summary (e.g. the stored daily digest): returned as-is for
   * as long as the prop holds it, never fetched and never cached, so it cannot
   * outlive the input it came with.
   */
  initialSummary?: string
}

export function useLazySummary({
  articleId,
  content,
  cluster,
  eager = false,
  variant = 'article',
  mode = 'auto',
  purpose,
  disabled = false,
  topic,
  initialSummary,
}: UseLazySummaryArgs) {
  const searchParams = useSearchParams()
  const activeTopic = (searchParams?.get('topic') || '').trim()
  const effectivePurpose = purpose || (variant === 'cluster' ? 'cluster' : 'article')

  const MIN_CLUSTER_SUMMARY_LENGTH = 160

  // Helper to strip any HTML tags from summaries that may come from fallbacks
  const stripHtml = (input: string): string =>
    (input || '')
      .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, ' ')
      .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()

  const cleanedClusterSummary = useMemo(() => {
    if (variant !== 'cluster') return ''
    return stripHtml(cluster?.summary || '')
  }, [variant, cluster?.summary])

  const hasServerSummaryForVariant =
    variant === 'cluster' && cleanedClusterSummary.length >= MIN_CLUSTER_SUMMARY_LENGTH

  const providedSummary = typeof initialSummary === 'string' ? stripHtml(initialSummary) : ''

  const [summary, setSummary] = useState<string>(
    variant === 'cluster' && hasServerSummaryForVariant ? cleanedClusterSummary : ''
  )
  const [hasRequested, setHasRequested] = useState(hasServerSummaryForVariant)

  const { elementRef, isIntersecting } = useIntersectionObserver({
    threshold: variant === 'cluster' ? 0.1 : 0.2,
    rootMargin: variant === 'cluster' ? '300px' : '200px',
    triggerOnce: true,
  })

  // Reset local state when target identity changes to avoid stale summaries
  useEffect(() => {
    const initialSummary =
      variant === 'cluster' && hasServerSummaryForVariant ? cleanedClusterSummary : ''
    setSummary(initialSummary)
    setHasRequested(variant === 'cluster' ? hasServerSummaryForVariant : false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    variant,
    articleId,
    cluster?.id,
    cluster?.clusterTitle,
    cleanedClusterSummary,
    hasServerSummaryForVariant,
  ])

  const topicMatches = (() => {
    if (!activeTopic) return true
    if (variant === 'cluster' && cluster) {
      const text = [
        cluster.clusterTitle,
        ...(cluster.articles?.map((a) => `${a.title} ${a.description || ''}`) || []),
      ].join(' ')
      return matchesTopic(activeTopic, text)
    }
    const text = `${content || ''}`
    return matchesTopic(activeTopic, text)
  })()

  // Ids only: the server loads the content itself. Null when this target has
  // no id the API accepts (it is then never fetched).
  const clusterId = cluster?.id
  const clusterMemberCount = cluster?.articles?.length ?? 0
  const requestBody = useMemo<SummarizeRequestBody | null>(() => {
    if (variant === 'cluster') {
      if (typeof clusterId !== 'string' || !CLUSTER_ID_PATTERN.test(clusterId)) return null
      if (clusterMemberCount < 1) return null
      return {
        kind: 'cluster',
        id: clusterId,
        n: Math.min(clusterMemberCount, MAX_CLUSTER_MEMBER_COUNT),
      }
    }
    if (effectivePurpose === 'category') {
      if (typeof topic !== 'string') return null
      if (!articleId || !CATEGORY_ID_PATTERN.test(articleId)) return null
      return { kind: 'category', topic, id: articleId }
    }
    return null
  }, [variant, clusterId, clusterMemberCount, effectivePurpose, topic, articleId])

  const unrequestableKey =
    variant === 'cluster' && cluster ? getClusterSummaryId(cluster) : articleId || ''

  const enabled = useMemo(() => {
    if (disabled || providedSummary || !requestBody) return false
    // Allow shorter thresholds when user explicitly requests (manual mode),
    // but still require some content to avoid 400 from the API.
    const lengthOk =
      variant === 'cluster'
        ? (cluster?.articles?.length ?? 0) > 0
        : !!content && (mode === 'manual' ? content.length > 30 : content.length > 100)

    if (mode === 'manual') {
      return lengthOk && hasRequested && !hasServerSummaryForVariant
    }
    return lengthOk && (eager || isIntersecting) && topicMatches && !hasServerSummaryForVariant
  }, [
    disabled,
    providedSummary,
    requestBody,
    variant,
    cluster,
    content,
    eager,
    isIntersecting,
    topicMatches,
    mode,
    hasRequested,
    hasServerSummaryForVariant,
  ])

  const {
    data,
    isFetching,
    error: queryError,
    refetch,
  } = useQuery({
    // A target the API cannot be asked about is never fetched; it still gets
    // its own key so no other target's data or error is shared with it.
    queryKey: requestBody
      ? ['summary', variant, effectivePurpose, requestBody]
      : ['summary', variant, effectivePurpose, 'local', unrequestableKey],
    enabled: enabled,
    initialData:
      requestBody && variant === 'cluster' && hasServerSummaryForVariant
        ? cleanedClusterSummary
        : undefined,
    staleTime: ENV_DEFAULTS.cacheTtlSeconds * 1000,
    gcTime: ENV_DEFAULTS.cacheTtlSeconds * 1000,
    // A failed generation is not retried automatically (each attempt is a paid
    // call); the user can retry explicitly. The one exception is a quiet error
    // with a short Retry-After.
    retry: shouldAutoRetrySummary,
    retryDelay: (_failureCount, err) =>
      err instanceof SummaryRequestError && err.retryAfter !== null ? err.retryAfter * 1000 : 0,
    // An errored query refetches only on remount or an explicit retry.
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryFn: async () => {
      const response = await fetch('/api/summarize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(requestBody),
      })
      if (!response.ok) {
        throw new SummaryRequestError(response.status, parseRetryAfter(response))
      }
      const json = await response.json()
      if (typeof json?.summary !== 'string' || !json.summary.trim()) {
        throw new SummaryRequestError(502, null)
      }
      return json.summary as string
    },
  })

  useEffect(() => {
    if (typeof data === 'string') setSummary(stripHtml(data))
  }, [data])

  // Error state comes from the query itself, so a later success clears it. A
  // provided or stored summary always wins over a cached error.
  const activeError =
    !providedSummary && !hasServerSummaryForVariant && queryError ? queryError : null
  const error = activeError
    ? activeError instanceof Error
      ? activeError.message
      : 'Failed to load summary'
    : null
  const isQuietError = activeError instanceof SummaryRequestError && activeError.quiet
  const isLoading = isFetching

  const handleRetry = useCallback(() => {
    setHasRequested(true)
    void refetch()
  }, [refetch])

  // Stable identity: callers run it from effects.
  const requestSummary = useCallback(() => {
    setHasRequested(true)
  }, [])

  return {
    elementRef,
    isIntersecting,
    summary: providedSummary || summary,
    isLoading,
    error,
    isQuietError,
    handleRetry,
    topicMatches,
    requestSummary,
  }
}
