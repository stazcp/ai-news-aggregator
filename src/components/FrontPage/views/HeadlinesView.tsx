'use client'

import { useMemo } from 'react'
import type { FrontPageReport, FrontPageStory } from '@/lib/homepage/frontPage'
import {
  briefHeadline,
  contrastingHeadlines,
  markOwnWords,
  type HeadlinePart,
} from '@/lib/homepage/headlines'
import { cn, plural } from '@/lib/utils'
import Brief, { Heading } from '../Brief'
import StoryImage from '../StoryImage'
import StoryLink from '../StoryLink'
import { TimeAgo } from '../time'
import type { FrontPageViewProps } from './types'

/** Stories that take turns in the big comparison. */
const FACED_OFF = 5
/** Stories a topic shows on the whole front page; the rest are one tap away. */
const SECTION_COUNT = 6
/** Topics with fewer stories left than this share one section. */
const MIN_SECTION = 3

type OpenStory = (id: string) => void

/** An outlet's headline: its own wording stands out, what the others also say is dimmed. */
function Quote({
  report,
  parts,
  loud,
  versus,
  className,
}: {
  report: FrontPageReport
  parts: HeadlinePart[]
  /** Its own wording marked, not only brighter. */
  loud?: boolean
  /** It answers the headline before it. */
  versus: boolean
  className?: string
}) {
  return (
    <a
      href={report.url}
      target="_blank"
      rel="noopener noreferrer"
      className={cn(
        'group/quote relative flex flex-col justify-between gap-4 bg-muted p-4 hover:bg-secondary',
        className
      )}
    >
      {versus && (
        <span
          aria-hidden
          className="display absolute -top-5 right-3 sm:-top-3.5 z-1 bg-hot px-2 py-1.5 text-sm text-background sm:right-auto sm:left-0 sm:-translate-x-1/2"
        >
          vs
        </span>
      )}
      <span
        className={cn(
          'font-medium text-muted-foreground [overflow-wrap:anywhere]',
          loud ? 'leading-[1.4]' : 'leading-snug'
        )}
      >
        {parts.map(({ text, own }, i) =>
          own ? (
            <span key={i} className={loud ? 'marker font-bold' : 'font-bold text-foreground'}>
              {text}
            </span>
          ) : (
            text
          )
        )}
      </span>
      <span className="text-sm font-semibold">
        {report.outlet}
        <span className="font-normal text-muted-foreground">
          {' · '}
          <TimeAgo iso={report.at} />
        </span>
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
  loud,
  className,
  quoteClassName,
}: {
  story: FrontPageStory
  count: number
  /** A headline already on screen, to differ from. */
  besides?: string
  loud?: boolean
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
      {quotes.map(({ report, parts }, i) => (
        <Quote
          key={report.url}
          report={report}
          parts={parts}
          loud={loud}
          versus={i === 1}
          className={quoteClassName}
        />
      ))}
    </div>
  )
}

function Kicker({ story, showTopic = true }: { story: FrontPageStory; showTopic?: boolean }) {
  return (
    <p className="flex flex-wrap gap-x-3 text-sm font-bold">
      <span className="text-hot">{plural(story.outletCount, 'outlet')}</span>
      {showTopic && <span className="text-muted-foreground">{story.topic}</span>}
    </p>
  )
}

/** One story at a time, told by up to four outlets. */
function FaceOff({
  stories,
  chosenId,
  chooseStory,
  openStory,
}: Pick<FrontPageViewProps, 'stories' | 'chosenId' | 'chooseStory' | 'openStory'>) {
  const story = stories.find((s) => s.id === chosenId) ?? stories[0]
  return (
    <div className="bg-card">
      {stories.length > 1 && (
        <div
          role="group"
          aria-label="Choose a story"
          className="no-scrollbar flex gap-px overflow-x-auto bg-background"
        >
          {stories.map((s) => (
            <button
              key={s.id}
              type="button"
              aria-pressed={s === story}
              onClick={() => chooseStory(s.id)}
              className="flex min-h-24 w-52 shrink-0 cursor-pointer items-start border-t-4 border-border bg-background py-3 pr-4 pl-3 text-left text-sm leading-snug font-semibold text-muted-foreground -outline-offset-2 hover:text-foreground aria-pressed:border-hot aria-pressed:bg-card aria-pressed:text-foreground lg:w-auto lg:flex-1"
            >
              <span className="line-clamp-3">{briefHeadline(s)}</span>
            </button>
          ))}
        </div>
      )}
      <article className="p-4 sm:p-8">
        <Kicker story={story} />
        <h3 className="display mt-3 max-w-[24ch] text-[1.9rem] leading-[1.02] sm:text-5xl lg:text-6xl">
          <StoryLink story={story} onOpen={openStory} className="underline-offset-4 hover:underline">
            {story.title}
          </StoryLink>
        </h3>
        {story.short && (
          <p className="mt-4 max-w-[70ch] text-base text-muted-foreground sm:text-lg">{story.short}</p>
        )}
        <div className="mt-6 grid items-start gap-5 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] lg:has-[>:only-child]:grid-cols-1">
          <StoryImage
            key={story.id}
            images={story.images}
            sizes="(min-width: 1024px) 520px, 100vw"
            priority={story === stories[0]}
          />
          <Quotes
            key={`${story.id} quotes`}
            story={story}
            count={4}
            loud
            className="clash grid h-full gap-1 sm:grid-cols-2 sm:has-[>:only-child]:grid-cols-1"
            quoteClassName="text-lg sm:p-5 lg:text-xl"
          />
        </div>
        <div className="mt-5 flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
          {contrastingHeadlines(story, 2).length > 1 && (
            <p className="text-sm text-muted-foreground">
              <span className="marker font-bold">Marked</span> is wording the other
              headlines here don&apos;t use.
            </p>
          )}
          <StoryLink
            story={story}
            onOpen={openStory}
            className="flex min-h-12 items-center bg-hot px-5 font-bold text-background hover:bg-foreground"
          >
            Summary and all {plural(story.outletCount, 'outlet')}
          </StoryLink>
        </div>
      </article>
    </div>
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
    <article className="flex flex-col bg-card p-4 sm:p-6">
      <div className="flex items-start gap-4">
        <div className="min-w-0 flex-1">
          <Kicker story={story} showTopic={showTopic} />
          <h3 className="display mt-2 text-xl leading-[1.08] sm:text-2xl">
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
        className="mt-5 grid flex-1 gap-1 sm:grid-cols-2 sm:has-[>:only-child]:grid-cols-1"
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
            className="min-h-11 shrink-0 cursor-pointer text-sm font-bold underline decoration-hot decoration-2 underline-offset-4 hover:underline"
          >
            All {plural(showAll.count, 'story', 'stories')}
            <span className="sr-only"> in {title}</span>
          </button>
        )}
      </div>
      <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-2">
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
  chosenId,
  chooseStory,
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
    <div className="gutter space-y-14 pt-8 sm:space-y-20">
      <section aria-labelledby="top-stories" >
        <h2 id="top-stories" className="sr-only">
          Top stories
        </h2>
        <FaceOff
          stories={first}
          chosenId={chosenId}
          chooseStory={chooseStory}
          openStory={openStory}
        />
      </section>
      {digest && <Brief topic={topic} digest={digest} />}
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
