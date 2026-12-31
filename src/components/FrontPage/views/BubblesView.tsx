'use client'

import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from 'react'
import { fitText, packCircles } from '@/lib/homepage/bubbles'
import type { FrontPageStory } from '@/lib/homepage/frontPage'
import { briefHeadline } from '@/lib/homepage/headlines'
import { cn, plural } from '@/lib/utils'
import Brief from '../Brief'
import StoryLink from '../StoryLink'
import { Readout, SplitScreen } from '../StoryParts'
import type { FrontPageViewProps } from './types'

const COUNT = 24
const GAP = 5
/** With fewer bubbles than this, they grow to use the space. */
const FEW = 14
const MIN_TEXT = 13
const MAX_TEXT = 36
/** How wide this typeface's letters are, as a share of the type size. */
const LETTER = 0.46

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
      while (r < smallest * 1.45 && !fitText(words, r, MIN_TEXT, MIN_TEXT, LETTER)) r += 2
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
      text: fitText(words, circles[i].r, MIN_TEXT, MAX_TEXT, LETTER),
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
  return (
    <aside
      aria-label="Chosen story"
      className="sticky top-18 hidden flex-col bg-card lg:flex"
    >
      <div className="brackets relative -mx-px -mt-px border border-line p-6">
        <Readout story={story} />
        <h2 ref={headingRef} tabIndex={-1} className="display mt-2 text-3xl outline-none">
          {story.title}
        </h2>
        {story.short && <p className="mt-3 leading-snug text-muted-foreground">{story.short}</p>}
      </div>
      <h3 className="sr-only">How outlets put it</h3>
      <SplitScreen story={story} count={3} besides={story.title} className="-mx-px" />
      <StoryLink
        story={story}
        onOpen={openStory}
        className="flex min-h-11 items-center justify-center bg-hot font-bold text-background hover:bg-foreground"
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

/** As a heat camera shows it: the more outlets, the closer to white. */
function heat(outlets: number, most: number): React.CSSProperties {
  const share = Math.sqrt(outlets / most)
  const hot = share > 0.85
  const core = Math.round(hot ? 215 + (40 * (share - 0.85)) / 0.15 : 38 + 78 * (share / 0.85) ** 2)
  const edge = core - (hot ? 50 : 24)
  return {
    background: `radial-gradient(circle at 45% 40%, rgb(${core} ${core} ${core}), rgb(${edge} ${edge + 1} ${edge + 3}))`,
    color: hot ? 'var(--background)' : undefined,
  }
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
    <div className="gutter pt-6">
      <div className="grid items-start gap-8 lg:grid-cols-[minmax(0,1fr)_minmax(0,21rem)] xl:grid-cols-[minmax(0,1fr)_minmax(0,26rem)]">
        <ul
          ref={mapRef}
          aria-label="Stories, most covered first"
          className="relative bg-[linear-gradient(#ffffff12_1px,transparent_1px),linear-gradient(90deg,#ffffff12_1px,transparent_1px)] bg-size-[44px_44px]"
          style={{ height }}
        >
          {bubbles.map(({ story: s, circle: { x, y, r }, words, text }, i) => {
            const className =
              'relative flex size-full cursor-pointer items-center justify-center rounded-full text-center font-semibold hover:outline-2 hover:outline-hot aria-pressed:brackets [--mark:var(--hot)] [--mark-inset:-5px]'
            const content = (
              <>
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
                className="bubble-in absolute hover:z-1 has-aria-pressed:z-1"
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
                    style={heat(s.outletCount, bubbles[0].story.outletCount)}
                  >
                    {content}
                  </button>
                ) : (
                  <StoryLink
                    story={s}
                    onOpen={openStory}
                    className={className}
                    style={heat(s.outletCount, bubbles[0].story.outletCount)}
                  >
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
          <h2 id="more-stories" className="display text-3xl">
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
