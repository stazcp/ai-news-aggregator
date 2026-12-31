'use client'

import Link from 'next/link'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Skeleton } from '@/components/ui'
import { useHomepageData } from '@/hooks/useHomepageData'
import type { FrontPage, FrontPageStory } from '@/lib/homepage/frontPage'
import { topicForCategory } from '@/lib/utils'
import Brief from './Brief'
import { Masthead, TopicNav } from './Masthead'
import { CompactStory, FeatureStory, LeadStory, type OpenStory } from './StoryCard'
import StoryPanel from './StoryPanel'
import { setUrl, useUrlParam } from './useUrlParam'

const SECONDARY_COUNT = 3
/** Stories a topic shows on the front page; the rest are one tap away. */
const SECTION_COUNT = 9
/** Topics with fewer stories left than this share one section. */
const MIN_SECTION = 3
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

const sectionClass = 'border-t-2 border-foreground pt-3'

function StorySection({
  title,
  stories,
  onOpen,
  showAll,
}: {
  title: string
  stories: FrontPageStory[]
  onOpen: OpenStory
  /** Opens the topic on its own, with this many stories. */
  showAll?: { count: number; open: () => void }
}) {
  const [first, ...rest] = stories
  return (
    <section aria-label={title} className={sectionClass}>
      <div className="mb-4 flex min-h-11 items-center justify-between gap-4">
        <h2 className="text-2xl font-bold tracking-tight">{title}</h2>
        {showAll && (
          <button
            type="button"
            onClick={showAll.open}
            className="min-h-11 cursor-pointer text-[15px] font-semibold underline underline-offset-4"
          >
            All {showAll.count} stories<span className="sr-only"> in {title}</span>
          </button>
        )}
      </div>
      <div className="grid gap-x-10 gap-y-6 md:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
        <FeatureStory story={first} onOpen={onOpen} showTopic={false} />
        {rest.length > 0 && (
          <div className="grid content-start gap-x-10 lg:grid-cols-2">
            {rest.map((story) => (
              <CompactStory key={story.id} story={story} onOpen={onOpen} />
            ))}
          </div>
        )}
      </div>
    </section>
  )
}

/** What the small topics have left, each story labelled with its topic. */
function AlsoToday({ stories, onOpen }: { stories: FrontPageStory[]; onOpen: OpenStory }) {
  return (
    <section aria-label="Also today" className={sectionClass}>
      <h2 className="mb-4 flex min-h-11 items-center text-2xl font-bold tracking-tight">
        Also today
      </h2>
      <div className="grid gap-x-10 gap-y-8 sm:grid-cols-2 lg:grid-cols-3">
        {stories.map((story) => (
          <FeatureStory key={story.id} story={story} onOpen={onOpen} />
        ))}
      </div>
    </section>
  )
}

function Loading({ notReady }: { notReady: boolean }) {
  return (
    <div className="pt-8" role="status">
      <p className={notReady ? 'mb-6' : 'sr-only'}>
        {notReady ? 'The news is not ready yet. Trying again…' : 'Loading the news'}
      </p>
      <div className="grid gap-10 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <div className="space-y-4">
          <Skeleton className="aspect-[3/2] w-full" />
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-2/3" />
        </div>
        <div className="space-y-4">
          <Skeleton className="h-6 w-1/2" />
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-24 w-full" />
        </div>
      </div>
    </div>
  )
}

function Message({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="py-16">
      <h2 className="text-2xl font-bold tracking-tight">{title}</h2>
      <div className="mt-2 max-w-[60ch] text-muted-foreground">{children}</div>
    </div>
  )
}

export default function FrontPageClient({ initial }: { initial?: FrontPage }) {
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

  const mainRef = useRef<HTMLElement>(null)

  const stories = topic ? pick(topic.storyIds) : (page?.stories ?? [])
  const digest = topic ? topic.digest : page?.digest
  const [lead, ...others] = stories
  const secondary = others.slice(0, SECONDARY_COUNT)
  const placed = new Set([lead, ...secondary].filter(Boolean).map((s) => s.id))
  const rest = others.slice(SECONDARY_COUNT)
  const sections = (page?.topics ?? []).map((t) => ({
    ...t,
    left: pick(t.storyIds).filter((s) => !placed.has(s.id)),
  }))
  const small = sections.filter((s) => s.left.length < MIN_SECTION).flatMap((s) => s.left)

  return (
    <div className="mx-auto max-w-7xl px-4 sm:px-6">
      <Masthead page={page} />
      {page && (
        <TopicNav
          topics={page.topics.map((t) => t.name)}
          active={topic?.name ?? ''}
          onSelect={selectTopic}
        />
      )}

      {waiting && (
        <div role="status" className="pointer-events-none sticky top-14 z-20 flex h-0 justify-center">
          <button
            type="button"
            onClick={() => {
              show()
              mainRef.current?.focus({ preventScroll: true })
              window.scrollTo({ top: 0 })
            }}
            className="pointer-events-auto mt-2 h-11 cursor-pointer rounded-full bg-primary px-5 font-semibold text-primary-foreground shadow-lg"
          >
            Show new stories
          </button>
        </div>
      )}

      <main ref={mainRef} tabIndex={-1} className="outline-none">
        {missing && !isFetching && lookedFor.current === storyParam && (
          <p role="status" className="mt-6 rounded-md bg-muted px-4 py-3">
            That story is no longer on the front page. Here is the latest news.
          </p>
        )}

        {!page && !error && <Loading notReady={notReady} />}
        {!page && !!error && (
          <Message title="The news could not be loaded">
            <p>Check your connection, then try again.</p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="mt-4 min-h-11 cursor-pointer rounded-md bg-primary px-5 font-semibold text-primary-foreground"
            >
              Try again
            </button>
          </Message>
        )}
        {page && !lead && (
          <Message title="No stories yet">
            <p>New stories are added every few hours.</p>
          </Message>
        )}

        {lead && (
          <div className="space-y-12 pt-6 sm:pt-8">
            {topic && <h2 className="sr-only">{topic.name}</h2>}
            <div className="grid gap-x-10 gap-y-10 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
              <LeadStory key={lead.id} story={lead} onOpen={openStory} />
              {digest && (
                <Brief title={topic ? `${topic.name} in brief` : 'Today in brief'} digest={digest} />
              )}
            </div>
            {secondary.length > 0 && (
              <div className="grid gap-x-10 gap-y-8 border-t pt-6 sm:grid-cols-2 lg:grid-cols-3">
                {secondary.map((story) => (
                  <FeatureStory key={story.id} story={story} onOpen={openStory} showTopic={!topic} />
                ))}
              </div>
            )}
            {topic && rest.length > 0 && (
              <StorySection title={`More in ${topic.name}`} stories={rest} onOpen={openStory} />
            )}
            {!topic &&
              sections
                .filter((s) => s.left.length >= MIN_SECTION)
                .map(({ name, storyIds, left }) => (
                  <StorySection
                    key={name}
                    title={name}
                    stories={left.slice(0, SECTION_COUNT)}
                    onOpen={openStory}
                    showAll={
                      left.length > SECTION_COUNT
                        ? { count: storyIds.length, open: () => selectTopic(name) }
                        : undefined
                    }
                  />
                ))}
            {!topic && small.length > 0 && <AlsoToday stories={small} onOpen={openStory} />}
          </div>
        )}
      </main>

      <footer className="mt-16 border-t py-8 text-sm text-muted-foreground">
        <p className="max-w-[70ch]">
          Stories are grouped and summarised by software, which makes mistakes. Every summary links
          to the original reports, so you can check it. The page covers the last two days and is
          updated every few hours.
        </p>
        <p className="mt-3">
          <Link href="/channels" className="underline underline-offset-2 hover:text-foreground">
            YouTube channels
          </Link>
        </p>
      </footer>

      <StoryPanel
        story={openedStory}
        related={openedStory ? pick(openedStory.relatedIds) : []}
        onOpen={openStory}
        onClose={closeStory}
      />
    </div>
  )
}
