'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useHomepageData } from '@/hooks/useHomepageData'
import type { FrontPage, FrontPageStory } from '@/lib/homepage/frontPage'
import { topicForCategory } from '@/lib/utils'
import { setUrl, useUrlParam } from './useUrlParam'

/** Scrolled further than this, the reader is in the middle of something. */
const READING_SCROLL_PX = 300

/**
 * The copy on screen, and a newer one waiting. New stories replace the page
 * while the reader is at the top with nothing open; otherwise they are offered.
 * A fuller copy of the same stories (summaries are written after the stories
 * are stored) goes in without asking.
 */
function useShownPage(latest: FrontPage | undefined, storyParam: string) {
  const [shown, setShown] = useState(latest)
  const has = (page?: FrontPage) => !!page?.stories.some((s) => s.id === storyParam)
  const reading = !!storyParam && has(shown)
  const linkedStoryArrived = !!storyParam && !has(shown) && has(latest)
  const hasNews = !!latest && !!shown && latest.lastUpdated > shown.lastUpdated
  const isFuller =
    !!latest &&
    !!shown &&
    latest.lastUpdated === shown.lastUpdated &&
    latest.generatedAt > shown.generatedAt
  const show = useCallback(() => setShown(latest), [latest])
  useEffect(() => {
    if (!latest || latest === shown) return
    const atTop = window.scrollY < READING_SCROLL_PX
    if (!shown || linkedStoryArrived || (!reading && (isFuller || (hasNews && atTop)))) {
      setShown(latest)
    }
  }, [latest, shown, reading, linkedStoryArrived, hasNews, isFuller])
  return { page: shown ?? latest, waiting: hasNews, show }
}

/**
 * What the front page knows and does, with no opinion on how it looks: which
 * stories to show, which one is open, and what a reader can do. The page's
 * state lives in the address (topic, story, view), so links and Back work.
 */
export function useFrontPage(initial?: FrontPage) {
  const { data, error, failureReason, isFetching, refetch } = useHomepageData(initial)
  const notReady = (failureReason as { status?: unknown } | null)?.status === 503

  const topicParam = useUrlParam('topic')
  const storyParam = useUrlParam('story')
  const { page, waiting, show } = useShownPage(data, storyParam)

  const byId = useMemo(() => new Map(page?.stories.map((s) => [s.id, s])), [page])
  const pick = (ids: string[]) =>
    ids.map((id) => byId.get(id)).filter((s): s is FrontPageStory => !!s)

  // Old links use other names for a topic ('AI', 'World News'); an unknown one
  // shows the whole page rather than an empty list.
  const topic = useMemo(() => {
    if (!topicParam || !page) return undefined
    const canonical = topicForCategory(topicParam) ?? topicParam
    return page.topics.find((t) => t.name.toLowerCase() === canonical.toLowerCase())
  }, [topicParam, page])

  const openedStory = byId.get(storyParam) ?? null
  const openedId = openedStory?.id

  // A linked story can be newer than this copy of the page: look once
  const missing = !!storyParam && !!page && !openedStory
  const lookedFor = useRef('')
  useEffect(() => {
    if (!missing || lookedFor.current === storyParam) return
    lookedFor.current = storyParam
    void refetch()
  }, [missing, storyParam, refetch])

  // True when this page added the panel's history entry, so closing can go back
  const pushedStory = useRef(false)
  // history.back() lands later; a second close before then would leave the site
  const closing = useRef(false)
  const openStory = useCallback(
    (id: string) => {
      if (openedId) return setUrl({ story: id }, 'replace')
      if (new URLSearchParams(window.location.search).get('story')) {
        setUrl({ story: '' }, 'replace')
      }
      setUrl({ story: id }, 'push')
      pushedStory.current = true
    },
    [openedId]
  )
  const closeStory = useCallback(() => {
    if (closing.current) return
    if (pushedStory.current) {
      closing.current = true
      window.history.back()
    } else setUrl({ story: '' }, 'replace')
  }, [])
  useEffect(() => {
    closing.current = false
    if (!storyParam) pushedStory.current = false
  }, [storyParam])

  const selectTopic = useCallback((name: string) => {
    setUrl({ topic: name, story: '' }, 'push')
    window.scrollTo({ top: 0 })
  }, [])

  const viewId = useUrlParam('view')
  /** '' goes back to the default view. */
  const selectView = useCallback((id: string) => setUrl({ view: id }, 'replace'), [])

  return {
    page,
    failed: !page && !!error,
    notReady,
    topic: topic?.name ?? '',
    stories: topic ? pick(topic.storyIds) : (page?.stories ?? []),
    digest: topic ? topic.digest : page?.digest,
    openedStory,
    relatedStories: openedStory ? pick(openedStory.relatedIds) : [],
    /** The address names a story that no copy of the page has. */
    storyGone: missing && !isFetching && lookedFor.current === storyParam,
    hasNewStories: waiting,
    showNewStories: show,
    openStory,
    closeStory,
    selectTopic,
    viewId,
    selectView,
  }
}
