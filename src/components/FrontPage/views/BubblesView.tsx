'use client'

import NextImage from 'next/image'
import { useMemo, useState, useSyncExternalStore } from 'react'
import { fitText, packCircles } from '@/lib/homepage/bubbles'
import type { FrontPageStory } from '@/lib/homepage/frontPage'
import { briefHeadline, contrastingHeadlines } from '@/lib/homepage/headlines'
import { cn, plural } from '@/lib/utils'
import StoryLink from '../StoryLink'
import type { FrontPageViewProps } from './types'

/** The space bubbles are packed into, in px at full size; it scales with the page. */
const WIDE = { width: 900, count: 24, minR: 60, maxR: 128, minText: 13, maxText: 30 }
const NARROW = { width: 360, count: 24, minR: 55, maxR: 92, minText: 12, maxText: 22 }
const GAP = 5
/** With fewer bubbles than this, they grow to use the space. */
const FEW = 14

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

const share = (part: number, whole: number) => `${((part / whole) * 100).toFixed(3)}%`

function layOut(stories: FrontPageStory[], space: typeof WIDE) {
  const shown = [...stories].sort((a, b) => b.outletCount - a.outletCount).slice(0, space.count)
  const most = Math.max(...shown.map((s) => s.outletCount))
  // Area, not width, grows with the number of outlets, as the eye reads it
  const scale = Math.min(1.5, Math.max(1, Math.sqrt(FEW / shown.length)))
  const radii = shown.map(
    (s) => scale * Math.max(space.minR, space.maxR * Math.sqrt(s.outletCount / most))
  )
  const { circles, height } = packCircles(radii, space.width, GAP)
  return {
    height,
    bubbles: shown.map((story, i) => {
      const circle = circles[i]
      const words = briefHeadline(story)
      const text = fitText(words, circle.r, space.minText, space.maxText)
      return { story, circle, words, text }
    }),
  }
}

/** The chosen story beside the bubbles, on screens with room for it. */
function Preview({ story, openStory }: { story: FrontPageStory; openStory: (id: string) => void }) {
  const quotes = useMemo(() => contrastingHeadlines(story, 3, story.title), [story])
  return (
    <aside
      aria-label="Chosen story"
      aria-live="polite"
      className="sticky top-18 hidden flex-col gap-4 rounded-xl border bg-card p-6 lg:flex"
    >
      <h2 className="text-2xl leading-tight font-semibold tracking-tight text-balance">{story.title}</h2>
      {story.short && <p className="text-muted-foreground">{story.short}</p>}
      <h3 className="mt-1 font-semibold">How outlets put it</h3>
      <ul className="space-y-2.5">
        {quotes.map((report) => (
          <li key={report.url}>
            <a
              href={report.url}
              target="_blank"
              rel="noopener noreferrer"
              className="block rounded-lg border bg-muted px-4 py-3 leading-snug hover:border-muted-foreground"
            >
              <span className="block text-sm font-semibold">{report.outlet}</span>
              {report.title}
              <span className="sr-only"> (opens in a new tab)</span>
            </a>
          </li>
        ))}
      </ul>
      <StoryLink
        story={story}
        onOpen={openStory}
        className="flex min-h-11 items-center justify-center rounded-md bg-primary font-semibold text-primary-foreground hover:bg-foreground"
      >
        Summary and all {plural(story.outletCount, 'outlet')}
      </StoryLink>
    </aside>
  )
}

/** The story's picture behind its words, dark enough to read them on any picture. */
function Backdrop({ story }: { story: FrontPageStory }) {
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
        sizes="256px"
        className="object-cover"
        onError={() => setFailed(failed + 1)}
      />
      <span className="absolute inset-0 bg-[#0f1419]/72 transition-colors group-hover:bg-[#0f1419]/60" />
    </>
  )
}

/** A map of the day: one bubble a story, bigger the more outlets report it. */
export default function BubblesView({ stories, openStory }: FrontPageViewProps) {
  const isDesktop = useIsDesktop()
  const space = isDesktop ? WIDE : NARROW
  const { bubbles, height } = useMemo(() => layOut(stories, space), [stories, space])
  const [chosen, setChosen] = useState('')
  const story = stories.find((s) => s.id === chosen) ?? bubbles[0].story

  const inBubbles = new Set(bubbles.map((b) => b.story.id))
  const others = stories.filter((s) => !inBubbles.has(s.id))

  return (
    <div className="gutter pt-6">
      <div className="grid items-start gap-8 lg:grid-cols-[minmax(0,1fr)_minmax(0,26rem)]">
        <ul
          aria-label="Stories, most covered first"
          className="@container relative"
          style={{ aspectRatio: `${space.width} / ${height}` }}
        >
          {bubbles.map(({ story: s, circle, words, text }) => {
            const size = ((text?.size ?? space.minText) / space.width) * 100
            return (
              <li
                key={s.id}
                className="absolute aspect-square"
                style={{
                  left: share(circle.x - circle.r, space.width),
                  top: share(circle.y - circle.r, height),
                  width: share(circle.r * 2, space.width),
                }}
              >
                <StoryLink
                  story={s}
                  onOpen={(id) => (isDesktop ? setChosen(id) : openStory(id))}
                  current={isDesktop && s === story}
                  className="group relative flex size-full items-center justify-center overflow-hidden rounded-full border bg-card text-center font-semibold hover:border-muted-foreground aria-[current=true]:border-3 aria-[current=true]:border-foreground"
                >
                  <Backdrop story={s} />
                  <span
                    className={cn('relative leading-[1.1]', text ? 'whitespace-pre' : 'line-clamp-5 px-[12%]')}
                    style={{ fontSize: `${size.toFixed(3)}cqw` }}
                  >
                    {text ? text.lines.join('\n') : words}
                  </span>
                  <span className="sr-only">, {plural(s.outletCount, 'outlet')}</span>
                </StoryLink>
              </li>
            )
          })}
        </ul>
        <Preview story={story} openStory={openStory} />
      </div>

      {others.length > 0 && (
        <section aria-labelledby="more-stories" className="mt-12">
          <h2 id="more-stories" className="text-xl font-semibold">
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
