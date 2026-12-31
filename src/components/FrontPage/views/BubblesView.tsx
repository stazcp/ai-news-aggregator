'use client'

import NextImage from 'next/image'
import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from 'react'
import { fitText, packCircles } from '@/lib/homepage/bubbles'
import type { FrontPageStory } from '@/lib/homepage/frontPage'
import { briefHeadline, contrastingHeadlines } from '@/lib/homepage/headlines'
import { cn, plural } from '@/lib/utils'
import Brief from '../Brief'
import StoryLink from '../StoryLink'
import { TimeAgo } from '../time'
import type { FrontPageViewProps } from './types'

const COUNT = 24
const GAP = 5
/** With fewer bubbles than this, they grow to use the space. */
const FEW = 14
const MIN_TEXT = 12
const MAX_TEXT = 30

const DESKTOP = '(min-width: 1024px)'
function useIsDesktop(): boolean {
  return useSyncExternalStore(
    (listener) => {
      const query = window.matchMedia(DESKTOP)
      query.addEventListener('change', listener)
      return () => query.removeEventListener('change', listener)
    },
    () => window.matchMedia(DESKTOP).matches,
    () => true
  )
}

/** An element's width in px, kept up to date. */
function useWidth() {
  const ref = useRef<HTMLUListElement>(null)
  const [width, setWidth] = useState(0)
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    const measure = () => setWidth(element.clientWidth)
    measure()
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [])
  return { ref, width }
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))

function layOut(stories: FrontPageStory[], width: number) {
  const shown = [...stories].sort((a, b) => b.outletCount - a.outletCount).slice(0, COUNT)
  const most = Math.max(...shown.map((s) => s.outletCount))
  const scale = clamp(Math.sqrt(FEW / shown.length), 1, 1.5)
  const smallest = scale * clamp(width * 0.15, 46, 60)
  const largest = scale * clamp(width * 0.25, 72, 128)
  // Area, not width, grows with the number of outlets, as the eye reads it.
  // From the least covered up: one grown to fit its words lifts those above it.
  let floor = smallest
  const sized = shown
    .map((story) => ({ story, words: briefHeadline(story) }))
    .reverse()
    .map(({ story, words }) => {
      let r = Math.max(floor, largest * Math.sqrt(story.outletCount / most))
      while (r < smallest * 1.45 && !fitText(words, r, MIN_TEXT, MIN_TEXT)) r += 2
      floor = r
      return { story, words, r }
    })
    .reverse()
  const { circles, height } = packCircles(
    sized.map(({ r }) => r),
    width,
    GAP
  )
  return {
    height,
    bubbles: sized.map(({ story, words }, i) => ({
      story,
      words,
      circle: circles[i],
      text: fitText(words, circles[i].r, MIN_TEXT, MAX_TEXT),
    })),
  }
}

/** The chosen story beside the bubbles, on screens with room for it. */
function Preview({
  story,
  openStory,
  headingRef,
  onBack,
}: {
  story: FrontPageStory
  openStory: (id: string) => void
  headingRef: RefObject<HTMLHeadingElement | null>
  onBack: () => void
}) {
  const quotes = useMemo(() => contrastingHeadlines(story, 3, story.title), [story])
  return (
    <aside
      aria-label="Chosen story"
      className="sticky top-18 hidden flex-col gap-4 border-t-4 border-hot bg-card p-6 lg:flex"
    >
      <h2
        ref={headingRef}
        tabIndex={-1}
        className="display text-3xl leading-[1.04] outline-none"
      >
        {story.title}
      </h2>
      {story.short && <p className="text-muted-foreground">{story.short}</p>}
      <h3 className="mt-1 font-bold">How outlets put it</h3>
      <ul className="space-y-1">
        {quotes.map((report) => (
          <li key={report.url}>
            <a
              href={report.url}
              target="_blank"
              rel="noopener noreferrer"
              className="block bg-muted px-4 py-3 leading-snug hover:bg-secondary"
            >
              <span className="block text-sm font-semibold">
                {report.outlet}
                <span className="font-normal text-muted-foreground">
                  {' · '}
                  <TimeAgo iso={report.at} />
                </span>
              </span>
              {report.title}
              <span className="sr-only"> (opens in a new tab)</span>
            </a>
          </li>
        ))}
      </ul>
      <StoryLink
        story={story}
        onOpen={openStory}
        className="flex min-h-12 items-center justify-center bg-hot font-bold text-background hover:bg-foreground"
      >
        Summary and all {plural(story.outletCount, 'outlet')}
      </StoryLink>
      <button
        type="button"
        onClick={onBack}
        className="sr-only cursor-pointer rounded-md font-medium focus:not-sr-only focus:min-h-11"
      >
        Back to the bubbles
      </button>
    </aside>
  )
}

/** The story's picture behind its words, dark enough to read them on any picture. */
function Backdrop({ story, size }: { story: FrontPageStory; size: number }) {
  const [failed, setFailed] = useState(0)
  const image = story.images[failed]
  if (!image) return null
  return (
    <>
      <NextImage
        key={image.url}
        src={image.url}
        alt=""
        fill
        sizes={`${Math.ceil(size)}px`}
        className="object-cover contrast-125 grayscale"
        onError={() => setFailed(failed + 1)}
      />
      <span className="absolute inset-0 bg-[#0f1419]/70 transition-colors group-hover:bg-[#0f1419]/60" />
    </>
  )
}

/** A map of the day: one bubble a story, bigger the more outlets report it. */
export default function BubblesView({
  topic,
  stories,
  digest,
  chosenId,
  chooseStory,
  openStory,
}: FrontPageViewProps) {
  const isDesktop = useIsDesktop()
  const { ref: mapRef, width } = useWidth()
  // Nothing can be measured before the first layout; that pass is never painted
  const space = width || 900
  const { bubbles, height } = useMemo(() => layOut(stories, space), [stories, space])
  const story = stories.find((s) => s.id === chosenId) ?? bubbles[0].story
  const previewRef = useRef<HTMLHeadingElement>(null)

  const inBubbles = new Set(bubbles.map((b) => b.story.id))
  const others = stories.filter((s) => !inBubbles.has(s.id))

  return (
    <div className="gutter pt-8">
      <div className="grid items-start gap-8 lg:grid-cols-[minmax(0,1fr)_minmax(0,21rem)] xl:grid-cols-[minmax(0,1fr)_minmax(0,26rem)]">
        <ul
          ref={mapRef}
          aria-label="Stories, most covered first"
          className="relative"
          style={{ height }}
        >
          {bubbles.map(({ story: s, circle: { x, y, r }, words, text }, i) => {
            const top = i === 0
            const className = cn(
              'group relative flex size-full cursor-pointer items-center justify-center overflow-hidden rounded-full border-2 text-center font-bold transition-transform hover:scale-104 aria-pressed:border-4 aria-pressed:border-foreground motion-reduce:transition-none',
              top ? 'border-hot bg-hot text-background' : 'bg-card hover:border-hot'
            )
            const content = (
              <>
                {!top && <Backdrop story={s} size={r * 2} />}
                <span
                  className={cn('relative leading-[1.1]', text ? 'whitespace-pre' : 'line-clamp-5 px-[12%]')}
                  style={{ fontSize: text?.size ?? MIN_TEXT }}
                >
                  {text ? text.lines.join('\n') : words}
                </span>
                <span className="sr-only">, {plural(s.outletCount, 'outlet')}</span>
              </>
            )
            return (
              <li
                key={s.id}
                className="bubble-in absolute hover:z-1"
                style={{
                  left: x - r,
                  top: y - r,
                  width: r * 2,
                  height: r * 2,
                  animationDelay: `${i * 18}ms`,
                }}
              >
                {isDesktop ? (
                  <button
                    type="button"
                    aria-pressed={s === story}
                    onClick={(event) => {
                      chooseStory(s.id)
                      // Pressed from the keyboard: the panel is many stops away
                      if (event.detail === 0) previewRef.current?.focus({ preventScroll: true })
                    }}
                    className={className}
                  >
                    {content}
                  </button>
                ) : (
                  <StoryLink story={s} onOpen={openStory} className={className}>
                    {content}
                  </StoryLink>
                )}
              </li>
            )
          })}
        </ul>
        <Preview
          story={story}
          openStory={openStory}
          headingRef={previewRef}
          onBack={() =>
            mapRef.current?.querySelector<HTMLElement>('[aria-pressed="true"]')?.focus()
          }
        />
      </div>

      {digest && (
        <div className="mt-12">
          <Brief topic={topic} digest={digest} />
        </div>
      )}

      {others.length > 0 && (
        <section aria-labelledby="more-stories" className="mt-12">
          <h2 id="more-stories" className="display text-2xl sm:text-3xl">
            {plural(others.length, 'more story', 'more stories')}
          </h2>
          <ul className="mt-3 grid gap-x-8 sm:grid-cols-2 lg:grid-cols-3">
            {others.map((s) => (
              <li key={s.id} className="border-t">
                <StoryLink
                  story={s}
                  onOpen={openStory}
                  className="block py-3.5 leading-snug underline-offset-4 hover:underline"
                >
                  {briefHeadline(s)}
                  <span className="whitespace-nowrap text-muted-foreground"> · {plural(s.outletCount, 'outlet')}</span>
                </StoryLink>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  )
}
