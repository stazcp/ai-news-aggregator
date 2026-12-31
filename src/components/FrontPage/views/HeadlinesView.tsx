'use client'

import { useMemo, useState } from 'react'
import type { FrontPageReport, FrontPageStory } from '@/lib/homepage/frontPage'
import {
  briefHeadline,
  contrastingHeadlines,
  markOwnWords,
  type HeadlinePart,
} from '@/lib/homepage/headlines'
import type { CategoryDigest } from '@/lib/utils'
import { cn, plural } from '@/lib/utils'
import StoryImage from '../StoryImage'
import StoryLink from '../StoryLink'
import type { FrontPageViewProps } from './types'

/** Stories that take turns in the big comparison. */
const FACED_OFF = 5
/** Stories a topic shows on the whole front page; the rest are one tap away. */
const SECTION_COUNT = 6
/** Topics with fewer stories left than this share one section. */
const MIN_SECTION = 3

type OpenStory = (id: string) => void

/** An outlet's headline: its own wording bright, what the others also say dimmed. */
function Quote({
  report,
  parts,
  className,
}: {
  report: FrontPageReport
  parts: HeadlinePart[]
  className?: string
}) {
  return (
    <a
      href={report.url}
      target="_blank"
      rel="noopener noreferrer"
      className={cn(
        'flex flex-col justify-between gap-3 rounded-lg border bg-muted p-4 hover:border-muted-foreground',
        className
      )}
    >
      <span className="leading-snug font-medium text-muted-foreground [overflow-wrap:anywhere]">
        {parts.map(({ text, own }, i) =>
          own ? (
            <span key={i} className="font-semibold text-foreground">
              {text}
            </span>
          ) : (
            text
          )
        )}
      </span>
      <span className="text-sm font-semibold">
        {report.outlet}
        <span className="sr-only"> (opens in a new tab)</span>
      </span>
    </a>
  )
}

/** Up to `count` headlines for one story, side by side. */
function Quotes({
  story,
  count,
  besides,
  className,
  quoteClassName,
}: {
  story: FrontPageStory
  count: number
  /** A headline already on screen, to differ from. */
  besides?: string
  className?: string
  quoteClassName?: string
}) {
  const quotes = useMemo(() => {
    const reports = contrastingHeadlines(story, count, besides)
    const marked = markOwnWords(reports.map((r) => r.title))
    return reports.map((report, i) => ({ report, parts: marked[i] }))
  }, [story, count, besides])
  return (
    <div className={className}>
      {quotes.map(({ report, parts }) => (
        <Quote key={report.url} report={report} parts={parts} className={quoteClassName} />
      ))}
    </div>
  )
}

function Heading({ id, children }: { id?: string; children: React.ReactNode }) {
  return (
    <h2 id={id} className="flex items-center gap-2.5 text-xl font-semibold">
      <span aria-hidden className="h-6 w-1 rounded-full bg-muted-foreground" />
      {children}
    </h2>
  )
}

const pillClass = 'rounded-full px-3 py-1 text-xs font-semibold'

function Pills({ story, showTopic = true }: { story: FrontPageStory; showTopic?: boolean }) {
  return (
    <p className="flex flex-wrap gap-2">
      <span className={cn(pillClass, 'bg-secondary')}>{plural(story.outletCount, 'outlet')}</span>
      {showTopic && (
        <span className={cn(pillClass, 'border text-muted-foreground')}>{story.topic}</span>
      )}
    </p>
  )
}

/** One story at a time, told by up to four outlets. */
function FaceOff({ stories, openStory }: { stories: FrontPageStory[]; openStory: OpenStory }) {
  const [chosen, setChosen] = useState('')
  const story = stories.find((s) => s.id === chosen) ?? stories[0]
  return (
    <div className="overflow-hidden rounded-xl border bg-card">
      {stories.length > 1 && (
        <div
          role="group"
          aria-label="Choose a story"
          className="no-scrollbar flex overflow-x-auto border-b"
        >
          {stories.map((s) => (
            <button
              key={s.id}
              type="button"
              aria-pressed={s === story}
              onClick={() => setChosen(s.id)}
              className="flex min-h-20 w-52 shrink-0 cursor-pointer items-center border-b-2 border-transparent px-4 py-3 text-left text-sm leading-snug font-medium text-muted-foreground -outline-offset-2 not-last:border-r not-last:border-r-border hover:text-foreground aria-pressed:border-b-primary aria-pressed:bg-muted aria-pressed:text-foreground lg:w-auto lg:flex-1"
            >
              <span className="line-clamp-3">{briefHeadline(s)}</span>
            </button>
          ))}
        </div>
      )}
      <article className="p-4 sm:p-6">
        <Pills story={story} />
        <h3 className="mt-3 text-2xl leading-tight font-semibold tracking-tight text-balance sm:text-[2rem]">
          <StoryLink story={story} onOpen={openStory} className="underline-offset-4 hover:underline">
            {story.title}
          </StoryLink>
        </h3>
        {story.short && (
          <p className="mt-2.5 max-w-[80ch] text-base text-muted-foreground sm:text-lg">{story.short}</p>
        )}
        <div className="mt-6 grid items-start gap-5 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] lg:has-[>:only-child]:grid-cols-1">
          <StoryImage
            key={story.id}
            images={story.images}
            sizes="(min-width: 1024px) 520px, 100vw"
            priority={story === stories[0]}
          />
          <Quotes
            story={story}
            count={4}
            className="grid h-full gap-3 sm:grid-cols-2 sm:has-[>:only-child]:grid-cols-1"
            quoteClassName="text-lg sm:p-5 lg:text-xl"
          />
        </div>
        <div className="mt-5 flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
          <p className="text-sm text-muted-foreground">
            The words in <span className="font-semibold text-foreground">white</span> are what sets
            each headline apart.
          </p>
          <StoryLink
            story={story}
            onOpen={openStory}
            className="flex min-h-11 items-center rounded-md bg-primary px-5 font-semibold text-primary-foreground hover:bg-foreground"
          >
            Summary and all {plural(story.outletCount, 'outlet')}
          </StoryLink>
        </div>
      </article>
    </div>
  )
}

function Brief({ title, digest }: { title: string; digest: CategoryDigest }) {
  return (
    <section aria-labelledby="brief-title">
      <Heading id="brief-title">{title}</Heading>
      <div className="mt-4 rounded-xl border bg-card p-4 sm:p-6">
        {digest.lede && <p className="max-w-[70ch] text-lg leading-snug font-medium">{digest.lede}</p>}
        {digest.takeaways.length > 0 && (
          <ul className="mt-4 grid gap-x-8 gap-y-3 md:grid-cols-3">
            {digest.takeaways.map((item) => (
              <li key={item} className="border-t pt-3 text-muted-foreground">
                {item}
              </li>
            ))}
          </ul>
        )}
        <p className="mt-4 text-sm text-muted-foreground">Written by AI from today&apos;s stories.</p>
      </div>
    </section>
  )
}

/** A story with the two headlines that put it most differently. */
function PairCard({
  story,
  openStory,
  showTopic,
}: {
  story: FrontPageStory
  openStory: OpenStory
  showTopic: boolean
}) {
  const name = useMemo(() => briefHeadline(story), [story])
  return (
    <article className="flex flex-col rounded-xl border bg-card p-4 sm:p-5">
      <div className="flex items-start gap-4">
        <div className="min-w-0 flex-1">
          <Pills story={story} showTopic={showTopic} />
          <h3 className="mt-2.5 text-xl leading-snug font-semibold tracking-tight text-balance">
            <StoryLink story={story} onOpen={openStory} className="underline-offset-4 hover:underline">
              {name}
            </StoryLink>
          </h3>
        </div>
        <StoryImage images={story.images} sizes="144px" className="w-28 shrink-0 sm:w-36" />
      </div>
      <Quotes
        story={story}
        count={2}
        besides={name}
        className="mt-4 grid flex-1 gap-2.5 sm:grid-cols-2 sm:has-[>:only-child]:grid-cols-1"
        quoteClassName="text-base"
      />
    </article>
  )
}

function Section({
  title,
  stories,
  openStory,
  mixed = false,
  showAll,
}: {
  title: string
  stories: FrontPageStory[]
  openStory: OpenStory
  /** Its stories come from several topics, so each names its own. */
  mixed?: boolean
  /** Opens the topic on its own, with this many stories. */
  showAll?: { count: number; open: () => void }
}) {
  return (
    <section aria-label={title}>
      <div className="flex min-h-11 items-center justify-between gap-4">
        <Heading>{title}</Heading>
        {showAll && (
          <button
            type="button"
            onClick={showAll.open}
            className="min-h-11 shrink-0 cursor-pointer text-sm font-medium underline-offset-4 hover:underline"
          >
            All {plural(showAll.count, 'story', 'stories')}
            <span className="sr-only"> in {title}</span>
          </button>
        )}
      </div>
      <div className="mt-3 grid grid-cols-1 gap-5 lg:grid-cols-2">
        {stories.map((story) => (
          <PairCard key={story.id} story={story} openStory={openStory} showTopic={mixed} />
        ))}
      </div>
    </section>
  )
}

/** Face-off: what happened, and how differently the outlets put it. */
export default function HeadlinesView({
  page,
  topic,
  stories,
  digest,
  openStory,
  selectTopic,
}: FrontPageViewProps) {
  const first = stories.slice(0, FACED_OFF)
  const rest = stories.slice(FACED_OFF)
  const left = new Map(rest.map((s) => [s.id, s]))
  const sections = page.topics.map(({ name, storyIds }) => ({
    name,
    count: storyIds.length,
    stories: storyIds.map((id) => left.get(id)).filter((s): s is FrontPageStory => !!s),
  }))
  const small = sections.filter((s) => s.stories.length < MIN_SECTION).flatMap((s) => s.stories)

  return (
    <div className="gutter space-y-10 pt-6">
      <section aria-labelledby="top-stories" className="space-y-4">
        <Heading id="top-stories">Top stories</Heading>
        <FaceOff stories={first} openStory={openStory} />
      </section>
      {digest && <Brief title={topic ? `${topic} in brief` : 'Today in brief'} digest={digest} />}
      {topic
        ? rest.length > 0 && <Section title={`More in ${topic}`} stories={rest} openStory={openStory} />
        : sections
            .filter((s) => s.stories.length >= MIN_SECTION)
            .map(({ name, count, stories: own }) => (
              <Section
                key={name}
                title={name}
                stories={own.slice(0, SECTION_COUNT)}
                openStory={openStory}
                showAll={
                  own.length > SECTION_COUNT ? { count, open: () => selectTopic(name) } : undefined
                }
              />
            ))}
      {!topic && small.length > 0 && (
        <Section title="Also today" stories={small} openStory={openStory} mixed />
      )}
    </div>
  )
}
