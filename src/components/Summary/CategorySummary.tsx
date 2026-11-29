import { useEffect, useMemo } from 'react'
import { StoryCluster } from '@/types'
import {
  buildCategorySummaryPayload,
  parseCategoryDigestSummary,
  simpleHash,
  topicForCategory,
} from '@/lib/utils'
import { useLazySummary } from '@/hooks/useLazySummary'
import { SummaryBase } from './SummaryBase'
import { AISummaryTitle, Badge, CategorySummaryContentSkeleton } from '@/components/ui'
import { Button } from '@/components/ui/button'

interface CategorySummaryProps {
  topic?: string
  clusters: StoryCluster[]
  isSummaryOpen: boolean
  onClose: () => void
  /** Stored whole-day digest; rendered directly for the no-topic view. */
  dailyDigest?: string
}

export function CategorySummary({
  topic,
  clusters,
  isSummaryOpen,
  onClose,
  dailyDigest,
}: CategorySummaryProps) {
  const isTrending = !topic
  const summaryTitle = isTrending ? 'Summary of the Day' : `${topic} Highlights`
  const slugSource = topic?.trim() || 'trending'
  const slug =
    slugSource
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'trending'

  // The API accepts only a TOPIC_KEYWORDS key. HomeClient already passes the
  // canonical topic and clusters filtered by it; this maps any other caller's
  // topic the same way (identity for a key).
  const requestTopic = isTrending ? '' : (topicForCategory(slugSource) ?? slugSource)
  const payload = useMemo(() => {
    return buildCategorySummaryPayload(
      isTrending ? "Today's top stories" : requestTopic,
      clusters,
      [], // No standalone articles - we only summarize clustered stories
      {
        maxClusters: 4,
        maxArticlesPerCluster: 2,
        maxStandaloneArticles: 0,
      }
    )
  }, [clusters, requestTopic, isTrending])
  const payloadId = payload?.id

  const mode: 'manual' = 'manual'

  const {
    elementRef,
    isIntersecting,
    summary,
    isLoading,
    error,
    isQuietError,
    topicMatches,
    requestSummary,
    handleRetry,
  } = useLazySummary({
    articleId: payload?.id || `category-${slug}-${simpleHash(slugSource)}`,
    content: payload?.content || '',
    eager: false,
    disabled: !isSummaryOpen || !payload,
    variant: 'article',
    mode,
    purpose: 'category',
    topic: requestTopic,
    // Served from the DB: opening the default digest makes no LLM call.
    initialSummary: isTrending ? dailyDigest : undefined,
  })

  // Must call all hooks before any early returns
  // Keyed on the payload id: a new clusters array with the same stories must
  // not re-trigger it.
  useEffect(() => {
    if (isSummaryOpen && payloadId) {
      requestSummary()
    }
  }, [isSummaryOpen, requestSummary, payloadId])

  const digest = parseCategoryDigestSummary(summary)

  // Early returns after all hooks
  if (!payload || !isSummaryOpen) {
    return null
  }

  // A stored digest was written from the batch job's stories, not the on-screen
  // payload, so its article count would be false: omit the label for it.
  const isStoredDigest = isTrending && !!dailyDigest
  const articleCountLabel = isStoredDigest
    ? null
    : `${payload.articleCount} article${payload.articleCount === 1 ? '' : 's'} analyzed`

  // The failure badge is for failed generations only; when no summary is
  // available right now the panel says so, and Retry stays either way.
  const errorContent = (
    <div className="inline-flex flex-wrap items-center gap-2">
      {isQuietError ? (
        <span className="text-sm text-muted-foreground">
          {summaryTitle} isn&apos;t available right now.
        </span>
      ) : (
        <Badge variant="outline" className="hidden sm:inline-flex text-xs text-destructive">
          Summary failed
        </Badge>
      )}
      <Button
        size="sm"
        variant="outline"
        onClick={handleRetry}
        className="relative overflow-hidden border border-destructive/20 text-destructive hover:bg-destructive/10 transition-all duration-300 cursor-pointer"
      >
        <span className="relative z-10 font-medium">🔄 Retry Summary</span>
        <div className="absolute inset-0 bg-gradient-to-r from-transparent via-destructive/20 to-transparent -translate-x-full animate-[shimmer_2s_infinite]"></div>
      </Button>
    </div>
  )

  return (
    <section className="max-w-5xl mx-auto mb-12 w-full px-4 sm:px-6 lg:px-0">
      <SummaryBase
        elementRef={elementRef}
        isLoading={isLoading}
        error={error}
        isIntersecting={isIntersecting && topicMatches}
        eager={false}
        className="rounded-2xl border border-border bg-card/60 backdrop-blur p-6 sm:p-7 shadow-sm"
        loadingContent={<CategorySummaryContentSkeleton />}
        errorContent={errorContent}
      >
        {summary ? (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <Badge variant="secondary">{summaryTitle}</Badge>
                {articleCountLabel && (
                  <span className="text-xs text-muted-foreground">{articleCountLabel}</span>
                )}
              </div>
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <span className="hidden sm:inline">AI-powered digest</span>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={onClose}
                  className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground cursor-pointer"
                >
                  Hide summary
                </Button>
              </div>
            </div>
            <AISummaryTitle />
            {digest.lede ? (
              <p className="text-base sm:text-lg leading-relaxed text-foreground font-medium">
                {digest.lede}
              </p>
            ) : null}
            {digest.takeaways.length > 0 ? (
              <ul className="space-y-3">
                {digest.takeaways.map((item, index) => (
                  <li
                    key={`${index}-${item}`}
                    className="flex items-start gap-3 text-sm sm:text-[15px] leading-relaxed text-foreground/85"
                  >
                    <span className="mt-2 inline-flex h-1.5 w-1.5 rounded-full bg-foreground/55 shrink-0" />
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
            ) : null}
            {articleCountLabel && (
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <span className="inline-flex h-1.5 w-1.5 rounded-full bg-accent animate-pulse" />
                <span>{articleCountLabel}</span>
              </div>
            )}
          </div>
        ) : null}
      </SummaryBase>
    </section>
  )
}

export default CategorySummary
