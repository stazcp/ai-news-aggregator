'use client'

import React, { useCallback, useMemo, useState } from 'react'
import StoryClusterCard from './StoryClusterCard'
import RelatedStoryModal from './StoryClusterCard/RelatedStoryModal'
import { StoryCluster } from '@/types'

const TOP_STORIES_COUNT = 4

interface NewsListProps {
  storyClusters: StoryCluster[]
}

/**
 * A card's React key and expansion identity. StoryCluster.id is optional in the
 * type (DB stories always carry one), so an id-less cluster falls back to its
 * title plus member ids — stable for that story, never shared with another.
 */
function storyKey(cluster: StoryCluster): string {
  return cluster.id ?? `${cluster.clusterTitle}::${(cluster.articleIds || []).join(',')}`
}

/**
 * The first card renders expanded by itself (isFirst), outside the parent's
 * expanded set, so it gets its own key: a story moving into or out of the
 * first slot remounts and its expansion is re-derived instead of carried over.
 */
function cardKey(cluster: StoryCluster, isFirst: boolean): string {
  return isFirst ? `${storyKey(cluster)}::first` : storyKey(cluster)
}

export default function NewsList({ storyClusters }: NewsListProps) {
  // Reader-expanded stories by storyKey, never by position: keyed by index, a
  // topic switch left the slot expanded over a different story, which then
  // fetched a summary nobody asked for.
  const [expandedClusters, setExpandedClusters] = useState<Set<string>>(new Set())
  const [showMoreStories, setShowMoreStories] = useState(false)
  const [modalClusterId, setModalClusterId] = useState<string | null>(null)

  const clusterMap = useMemo(
    () => new Map(storyClusters.filter((c) => c.id).map((c) => [c.id!, c])),
    [storyClusters]
  )

  const modalCluster = modalClusterId ? clusterMap.get(modalClusterId) ?? null : null
  const modalRelated = useMemo(() => {
    if (!modalCluster) return []
    return (modalCluster.relatedClusterIds || [])
      .map((id) => clusterMap.get(id))
      .filter(Boolean) as StoryCluster[]
  }, [modalCluster, clusterMap])

  const handleRelatedClick = useCallback((id: string) => {
    setModalClusterId(id)
  }, [])

  const handleClusterExpansion = useCallback((key: string, isExpanded: boolean) => {
    setExpandedClusters((prev) => {
      const newSet = new Set(prev)
      if (isExpanded) {
        newSet.add(key)
      } else {
        newSet.delete(key)
      }
      return newSet
    })
  }, [])

  // Split clusters into top stories and more stories
  const topStories = storyClusters.slice(0, TOP_STORIES_COUNT)
  const moreStories = storyClusters.slice(TOP_STORIES_COUNT)

  // Clear "More Stories" expansion state when section is hidden: its cards
  // unmount and remount collapsed.
  const handleToggleMoreStories = () => {
    if (showMoreStories) {
      setExpandedClusters((expanded) => {
        const newSet = new Set(expanded)
        for (const cluster of moreStories) newSet.delete(storyKey(cluster))
        return newSet
      })
    }
    setShowMoreStories(!showMoreStories)
  }

  if (storyClusters.length === 0) {
    return (
      <div className="text-center py-16">
        <div className="text-5xl mb-4">📰</div>
        <h3 className="text-xl font-semibold text-foreground mb-2">No stories yet</h3>
        <p className="text-muted-foreground">
          Check back soon for AI-synthesized news stories from multiple sources.
        </p>
      </div>
    )
  }

  return (
    <div className="space-y-10 lg:space-y-12">
      <RelatedStoryModal
        cluster={modalCluster}
        relatedClusters={modalRelated}
        onClose={() => setModalClusterId(null)}
        onRelatedClick={handleRelatedClick}
      />

      {/* Top Stories Section */}
      <section>
        <h3 className="mb-4 flex items-center gap-2 text-lg font-semibold text-foreground">
          <span className="h-6 w-1 rounded-full bg-accent"></span>
          Top Stories
        </h3>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          {topStories.map((cluster, index) => {
            const key = storyKey(cluster)
            const isExpanded = expandedClusters.has(key)
            const shouldSpanFullWidth = index === 0 || isExpanded
            const relatedClusters = (cluster.relatedClusterIds || [])
              .map((id) => clusterMap.get(id))
              .filter(Boolean) as StoryCluster[]

            return (
              <div
                key={cardKey(cluster, index === 0)}
                className={shouldSpanFullWidth ? 'md:col-span-2' : ''}
              >
                <StoryClusterCard
                  cluster={cluster}
                  relatedClusters={relatedClusters}
                  isFirst={index === 0}
                  initialExpanded={isExpanded}
                  onExpansionChange={(expanded) => handleClusterExpansion(key, expanded)}
                  onRelatedClick={handleRelatedClick}
                />
              </div>
            )
          })}
        </div>
      </section>

      {/* More Stories Section (expandable) */}
      {moreStories.length > 0 && (
        <section>
          <button
            onClick={handleToggleMoreStories}
            className="w-full flex items-center justify-between py-3 px-4 rounded-lg bg-muted/50 hover:bg-muted transition-colors group"
          >
            <div className="flex items-center gap-2">
              <span className="h-6 w-1 rounded-full bg-muted-foreground/30 group-hover:bg-accent transition-colors"></span>
              <span className="text-lg font-semibold text-foreground">More Stories</span>
              <span className="text-sm text-muted-foreground">({moreStories.length})</span>
            </div>
            <svg
              className={`w-5 h-5 text-muted-foreground transition-transform duration-200 ${
                showMoreStories ? 'rotate-180' : ''
              }`}
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
            >
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
            </svg>
          </button>

          {showMoreStories && (
            <div className="mt-6 grid grid-cols-1 md:grid-cols-2 gap-6">
              {moreStories.map((cluster) => {
                const key = storyKey(cluster)
                const isExpanded = expandedClusters.has(key)
                const relatedClusters = (cluster.relatedClusterIds || [])
                  .map((id) => clusterMap.get(id))
                  .filter(Boolean) as StoryCluster[]

                return (
                  <div key={cardKey(cluster, false)} className={isExpanded ? 'md:col-span-2' : ''}>
                    <StoryClusterCard
                      cluster={cluster}
                      relatedClusters={relatedClusters}
                      isFirst={false}
                      initialExpanded={isExpanded}
                      onExpansionChange={(expanded) => handleClusterExpansion(key, expanded)}
                      onRelatedClick={handleRelatedClick}
                    />
                  </div>
                )
              })}
            </div>
          )}
        </section>
      )}
    </div>
  )
}
