import { CategorySummaryContentSkeleton } from '@/components/ui'
import { Button } from '@/components/ui/button'
import { useLazySummary } from '@/hooks/useLazySummary'
import { StoryCluster } from '@/types'
import { isUsableClusterSummary } from '@/lib/utils'
import { SummaryBase } from './SummaryBase'

interface ClusterSummaryProps {
  cluster: StoryCluster
  eager?: boolean
  /** Never fetch; show any usable stored summary (any length), else the headline list. */
  disabled?: boolean
}

export default function ClusterSummary({
  cluster,
  eager = false,
  disabled = false,
}: ClusterSummaryProps) {
  const {
    elementRef,
    isIntersecting,
    summary,
    isLoading,
    error,
    isQuietError,
    handleRetry,
    topicMatches,
  } = useLazySummary({
      cluster,
      eager,
      variant: 'cluster',
      disabled,
      initialSummary:
        disabled && isUsableClusterSummary(cluster.summary) ? cluster.summary : undefined,
    })

  const headlineFallback = (
    <p className="text-base leading-relaxed text-muted-foreground">
      {(cluster.articles || [])
        .slice(0, 3)
        .map((a) => a.title)
        .join(' • ')}
    </p>
  )

  const retryButton = (
    <Button
      size="sm"
      variant="outline"
      onClick={handleRetry}
      className="border border-destructive/20 text-destructive hover:bg-destructive/10 cursor-pointer"
    >
      🔄 Retry summary
    </Button>
  )

  const headerBadge = (
    <div className="flex items-center gap-2 mb-3">
      <div className="flex items-center gap-2 px-3 py-1 bg-accent/10 rounded-full border border-accent/20">
        <span className="text-accent text-sm">✨</span>
        <span className="text-sm font-medium text-accent">AI Analysis</span>
      </div>
    </div>
  )

  return (
    <SummaryBase
      elementRef={elementRef}
      isLoading={isLoading}
      error={error}
      isIntersecting={isIntersecting && topicMatches}
      eager={eager}
      headerBadge={headerBadge}
      loadingContent={<CategorySummaryContentSkeleton />}
      // Summaries are not retried automatically (each attempt is a paid
      // generation), so a failure keeps a way back. When no summary is
      // available right now (quiet error), the headlines stand in for it.
      errorContent={
        isQuietError ? (
          <div className="space-y-3">
            {headlineFallback}
            {retryButton}
          </div>
        ) : (
          retryButton
        )
      }
      placeholderContent={
        <p className="text-lg text-muted-foreground">
          AI-powered analysis will load when this section becomes visible
        </p>
      }
    >
      {summary ? (
        <>
          <div className="prose prose-lg max-w-none">
            <p className="text-lg leading-relaxed text-foreground font-medium">{summary}</p>
          </div>
          <div className="flex items-center gap-2 text-xs text-muted-foreground pt-2">
            <div className="w-1 h-1 bg-accent rounded-full animate-pulse"></div>
            <span>Generated from {cluster?.articles?.length || 0} sources using AI</span>
          </div>
        </>
      ) : (
        // Fallback paragraph constructed from top article titles when summary not yet available
        <div className="prose prose-lg max-w-none">{headlineFallback}</div>
      )}
    </SummaryBase>
  )
}
