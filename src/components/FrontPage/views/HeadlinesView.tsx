'use client'

import { useMemo } from 'react'
import { reportsPerHour } from '@/lib/homepage/activity'
import type { FrontPageStory } from '@/lib/homepage/frontPage'
import { briefHeadline } from '@/lib/homepage/headlines'
import { cn, plural } from '@/lib/utils'
import Brief, { Heading } from '../Brief'
import StoryImage, { StoryBackdrop } from '../StoryImage'
import StoryLink from '../StoryLink'
import { Readout, SplitScreen } from '../StoryParts'
import type { FrontPageViewProps } from './types'

/** Stories that take turns in the big comparison. */
const FACED_OFF = 5
/** Stories a topic shows on the whole front page; the rest are one tap away. */
const SECTION_COUNT = 6
/** Topics with fewer stories left than this share one section. */
const MIN_SECTION = 3

type OpenStory = (id: string) => void

/** When the story's reports came in, an hour a bar. */
function Activity({ story, until }: { story: FrontPageStory; until: string }) {
  const hours = useMemo(() => reportsPerHour(story, until), [story, until])
  const most = Math.max(...hours, 1)
  return (
    <figure className="mt-5 max-w-3xl">
      <div aria-hidden className="flex h-11 items-end gap-[3px]">
        {hours.map((count, i) => (
          <span
            key={i}
            className={cn('min-h-px flex-1', count > 0 ? 'bg-hot' : 'bg-foreground/40')}
            style={{ height: `${(count / most) * 100}%` }}
          />
        ))}
      </div>
      <figcaption className="readout mt-1.5 flex justify-between gap-4 text-foreground">
        <span>Reports an hour</span>
        <span>Last {hours.length} hours</span>
      </figcaption>
    </figure>
  )
}

/** One story at a time in the viewfinder, told by up to four outlets below it. */
function FaceOff({
  stories,
  until,
  chosenId,
  chooseStory,
  openStory,
}: Pick<FrontPageViewProps, 'stories' | 'chosenId' | 'chooseStory' | 'openStory'> & {
  until: string
}) {
  const story = stories.find((s) => s.id === chosenId) ?? stories[0]
  return (
    <div>
      {stories.length > 1 && (
        <div
          role="group"
          aria-label="Choose a story"
          className="no-scrollbar -mx-4 flex gap-2 overflow-x-auto px-4 pb-3 sm:mx-0 sm:px-0"
        >
          {stories.map((s) => (
            <button
              key={s.id}
              type="button"
              aria-pressed={s === story}
              onClick={() => chooseStory(s.id)}
              className="flex min-h-24 w-48 shrink-0 cursor-pointer flex-col gap-1 border p-3 text-left leading-tight font-medium text-muted-foreground -outline-offset-2 hover:text-foreground aria-pressed:border-hot aria-pressed:bg-card aria-pressed:text-foreground lg:w-auto lg:flex-1"
            >
              <span aria-hidden className="readout font-semibold text-hot">
                {plural(s.outletCount, 'outlet')}
              </span>
              <span className="line-clamp-3">{briefHeadline(s)}</span>
            </button>
          ))}
        </div>
      )}
      <article>
        <div
          key={story.id}
          className="brackets lock-on relative isolate flex min-h-80 flex-col justify-end border border-b-0 border-line bg-[radial-gradient(ellipse_at_70%_30%,#6c7278,#33373b_38%,#17191b_80%)] px-6 pt-10 pb-8 sm:min-h-112 sm:px-9"
        >
          <StoryBackdrop images={story.images} priority={story === stories[0]} />
          <Readout story={story} className="text-foreground" />
          <h3 className="display mt-2 max-w-[24ch] text-[2.1rem] text-balance sm:text-5xl">
            <StoryLink story={story} onOpen={openStory} className="underline-offset-4 hover:underline">
              {story.title}
            </StoryLink>
          </h3>
          {story.short && <p className="mt-3 max-w-[62ch] text-lg leading-snug">{story.short}</p>}
          <Activity story={story} until={until} />
        </div>
        <SplitScreen story={story} count={4} className="grid-cols-2 lg:grid-cols-4" />
        <div className="mt-4 flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
          <p className="readout">Bold wording is what only that outlet says.</p>
          <StoryLink
            story={story}
            onOpen={openStory}
            className="flex min-h-11 items-center bg-hot px-5 font-bold text-background hover:bg-foreground"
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
    <article className="flex flex-col border bg-card">
      <div className="flex flex-1 items-start gap-4 p-4">
        <div className="min-w-0 flex-1">
          <Readout story={story} showTopic={showTopic} />
          <h3 className="display mt-2 text-2xl text-balance">
            <StoryLink story={story} onOpen={openStory} className="underline-offset-4 hover:underline">
              {name}
            </StoryLink>
          </h3>
        </div>
        <StoryImage images={story.images} sizes="144px" className="w-24 shrink-0 contrast-125 grayscale sm:w-32" />
      </div>
      <SplitScreen story={story} count={2} besides={name} className="grid-cols-2" />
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
            className="min-h-11 shrink-0 cursor-pointer text-sm font-bold underline decoration-hot underline-offset-4 hover:underline"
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
    <div className="gutter space-y-12 pt-6 sm:space-y-16">
      <section aria-labelledby="top-stories" >
        <h2 id="top-stories" className="sr-only">
          Top stories
        </h2>
        <FaceOff
          stories={first}
          until={page.lastUpdated}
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
