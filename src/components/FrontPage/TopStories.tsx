'use client'

import { ChevronLeft, ChevronRight } from 'lucide-react'
import { useLayoutEffect, useRef, type ReactNode } from 'react'
import type { FrontPageStory } from '@/lib/homepage/frontPage'
import { cn, plural } from '@/lib/utils'
import { Photo, Print, useStoryPhoto } from './StoryImage'
import StoryLink from './StoryLink'
import { FacingPosters, GROUNDS, Poster, Sides, sidesOf } from './StoryParts'

const SIZES = '(min-width: 1200px) 740px, (min-width: 1024px) 62vw, 100vw'

function Slide({
  story,
  position,
  count,
  openStory,
}: {
  story: FrontPageStory
  position: number
  count: number
  openStory: (id: string) => void
}) {
  const { photo, onError } = useStoryPhoto(story.images)
  const facing = photo ? [] : sidesOf(story).map(({ report }) => report)
  const first = position === 0
  // Covers the slide, so a tap anywhere opens the story
  const link = (words: ReactNode) => (
    <StoryLink
      story={story}
      onOpen={openStory}
      className="after:absolute after:inset-0 after:z-1 focus-visible:outline-none focus-visible:after:outline-2 focus-visible:after:-outline-offset-4 focus-visible:after:outline-ring"
    >
      {words}
    </StoryLink>
  )
  const outlets = <p className="text-sm font-semibold">{plural(story.outletCount, 'outlet')}</p>

  return (
    <li
      aria-label={`${position + 1} of ${count}`}
      className="relative flex w-full shrink-0 snap-start snap-always flex-col overflow-hidden bg-card isolate"
    >
      {photo && !photo.small ? (
        <>
          {/* Behind the words without positioning them, so that the link covers the slide */}
          <div className="absolute inset-0 -z-1">
            <Photo
              url={photo.url}
              sizes={SIZES}
              onError={onError}
              priority={first}
              eager={position === 1}
            />
          </div>
          <div className="shade mt-auto px-4 pt-24 pb-5 text-white sm:px-7 sm:pb-7">
            {outlets}
            <h2 className="display mt-1 text-[1.9rem] text-balance sm:text-5xl">
              {link(story.title)}
            </h2>
            {story.short && (
              <p className="mt-2 line-clamp-4 max-w-[62ch] leading-snug">{story.short}</p>
            )}
          </div>
        </>
      ) : (
        <>
          {facing.length === 2 ? (
            <div aria-hidden className="grid min-h-0 flex-1 grid-rows-2">
              <FacingPosters reports={facing} />
            </div>
          ) : (
            <div aria-hidden className="relative min-h-0 flex-1">
              <Poster
                text={story.title}
                shape={0.5}
                ground={GROUNDS[1]}
                print={
                  photo && <Print url={photo.url} onError={onError} className="mt-2 ml-1 w-48" />
                }
                className="px-4"
              />
            </div>
          )}
          <div className="bg-background px-4 pt-3 pb-4">
            {outlets}
            {facing.length === 2 ? (
              <h2 className="display mt-0.5 text-xl text-balance">{link(story.title)}</h2>
            ) : (
              <>
                {/* Hiding the whole heading would clip the link's reach to nothing */}
                <h2>{link(<span className="sr-only">{story.title}</span>)}</h2>
                {story.short && <p className="mt-1 line-clamp-3 leading-snug">{story.short}</p>}
              </>
            )}
          </div>
        </>
      )}
    </li>
  )
}

const arrowClass =
  'absolute top-4 z-2 hidden size-12 cursor-pointer items-center justify-center rounded-full bg-black/75 text-white hover:bg-black aria-disabled:opacity-40 sm:flex'

/** The day's main stories, a screen each, and how two outlets put the one showing. */
export default function TopStories({
  stories,
  chosenId,
  chooseStory,
  openStory,
}: {
  stories: FrontPageStory[]
  chosenId: string
  chooseStory: (id: string) => void
  openStory: (id: string) => void
}) {
  const railRef = useRef<HTMLUListElement>(null)
  const at = Math.max(
    0,
    stories.findIndex((s) => s.id === chosenId)
  )
  const story = stories[at]

  /** The slide the rail is at, as far as it has told. */
  const shownRef = useRef(0)
  const aimRef = useRef({ to: 0, time: 0 })

  const followRail = () => {
    const rail = railRef.current
    if (!rail?.clientWidth) return
    const now = Math.round(rail.scrollLeft / rail.clientWidth)
    shownRef.current = now
    // Back at the first is where the page began: nothing chosen
    if (now !== at && stories[now]) chooseStory(now === 0 ? '' : stories[now].id)
  }
  const followRailRef = useRef(followRail)
  followRailRef.current = followRail

  // The page can be swiped before this code runs: keep the reader's place
  useLayoutEffect(() => followRailRef.current(), [])

  // The story showing moved or was reset without the rail: bring the rail along
  useLayoutEffect(() => {
    const rail = railRef.current
    if (!rail || shownRef.current === at) return
    shownRef.current = at
    rail.scrollTo?.({ left: at * rail.clientWidth, behavior: 'instant' })
  }, [at])

  const go = (step: number) => {
    const rail = railRef.current
    if (!rail) return
    // A second press while the rail still moves goes one further
    const from = Date.now() - aimRef.current.time < 600 ? aimRef.current.to : at
    const to = Math.min(stories.length - 1, Math.max(0, from + step))
    aimRef.current = { to, time: Date.now() }
    rail.scrollTo({ left: to * rail.clientWidth })
  }

  return (
    <section
      aria-label="Top stories"
      className="lg:gutter lg:grid lg:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)] lg:gap-6 lg:pt-6"
    >
      <div className="min-w-0">
        <div className="relative">
          <ul
            ref={railRef}
            onScroll={followRail}
            className="no-scrollbar flex h-[clamp(25rem,62svh,36rem)] snap-x snap-mandatory overflow-x-auto overscroll-x-contain motion-safe:scroll-smooth"
          >
            {stories.map((s, i) => (
              <Slide
                key={s.id}
                story={s}
                position={i}
                count={stories.length}
                openStory={openStory}
              />
            ))}
          </ul>
          <button
            type="button"
            aria-label="Previous story"
            aria-disabled={at === 0}
            onClick={() => go(-1)}
            className={cn(arrowClass, 'right-18')}
          >
            <ChevronLeft aria-hidden />
          </button>
          <button
            type="button"
            aria-label="Next story"
            aria-disabled={at === stories.length - 1}
            onClick={() => go(1)}
            className={cn(arrowClass, 'right-4')}
          >
            <ChevronRight aria-hidden />
          </button>
        </div>
        {stories.length > 1 && (
          <div aria-hidden className="flex gap-1 px-4 pt-2.5 lg:px-0">
            {stories.map((s, i) => (
              <span key={s.id} className={cn('h-1 flex-1', i === at ? 'bg-hot' : 'bg-line')} />
            ))}
          </div>
        )}
      </div>

      <div className="min-w-0 pt-5 lg:pt-0">
        {story.sides.length === 2 && (
          <>
            <h2 className="display px-4 pb-3 text-xl lg:px-0">Same story, two headlines</h2>
            <Sides
              key={story.id}
              story={story}
              sizes="(min-width: 1200px) 210px, (min-width: 1024px) 18vw, 50vw"
            />
            <p className="px-4 pt-2 text-sm text-muted-foreground lg:px-0">
              Underlined: what only that outlet says.
            </p>
          </>
        )}
        <div className="px-4 pt-4 lg:px-0">
          <StoryLink
            story={story}
            onOpen={openStory}
            className="flex min-h-12 items-center justify-center rounded-md bg-hot px-5 text-center font-bold text-background hover:bg-foreground"
          >
            Summary and{' '}
            {story.outletCount === 1 ? 'the report' : `all ${story.outletCount} outlets`}
          </StoryLink>
        </div>
      </div>
    </section>
  )
}
