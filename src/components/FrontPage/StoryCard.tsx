'use client'

import type { MouseEvent } from 'react'
import type { FrontPageStory } from '@/lib/homepage/frontPage'
import { cn } from '@/lib/utils'
import Coverage from './Coverage'
import StoryImage from './StoryImage'
import { TimeAgo } from './time'

export type OpenStory = (id: string) => void

/** The headline is a real link that covers its card; a plain click opens the panel. */
function Headline({
  story,
  onOpen,
  className,
  as: Tag = 'h3',
}: {
  story: FrontPageStory
  onOpen: OpenStory
  className?: string
  as?: 'h2' | 'h3'
}) {
  const handleClick = (event: MouseEvent) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    onOpen(story.id)
  }
  return (
    <Tag className={cn('font-bold tracking-tight text-balance', className)}>
      <a
        href={`/?story=${encodeURIComponent(story.id)}`}
        onClick={handleClick}
        className="decoration-2 underline-offset-[0.15em] after:absolute after:inset-0 after:z-10 group-hover:underline"
      >
        {story.title}
      </a>
    </Tag>
  )
}

function Kicker({ story, showTopic = true }: { story: FrontPageStory; showTopic?: boolean }) {
  return (
    <p className="text-[13px] text-muted-foreground">
      {showTopic && <span className="font-semibold text-foreground">{story.topic}</span>}
      {showTopic && <span aria-hidden> · </span>}
      <TimeAgo iso={story.updatedAt} />
    </p>
  )
}

/** Words before the picture, so the first screen says something while it loads. */
export function LeadStory({ story, onOpen }: { story: FrontPageStory; onOpen: OpenStory }) {
  return (
    <article className="group relative">
      <Kicker story={story} />
      <Headline
        as="h2"
        story={story}
        onOpen={onOpen}
        className="mt-1.5 text-3xl leading-[1.08] sm:text-[2.75rem]"
      />
      {story.short && (
        <p className="mt-3 max-w-[60ch] font-serif text-lg leading-relaxed">{story.short}</p>
      )}
      <Coverage story={story} names={4} className="mt-3" />
      <StoryImage
        images={story.images}
        sizes="(min-width: 1280px) 800px, (min-width: 1024px) 64vw, 100vw"
        priority
        className="mt-5"
      />
    </article>
  )
}

/** Picture on top: the secondary stories and each section's first. */
export function FeatureStory({
  story,
  onOpen,
  showTopic,
}: {
  story: FrontPageStory
  onOpen: OpenStory
  showTopic?: boolean
}) {
  return (
    <article className="group relative">
      <StoryImage
        images={story.images}
        sizes="(min-width: 1280px) 390px, (min-width: 640px) 45vw, 100vw"
        className="mb-3"
      />
      <Kicker story={story} showTopic={showTopic} />
      <Headline story={story} onOpen={onOpen} className="mt-1 text-xl leading-snug" />
      {story.short && (
        <p className="mt-2 font-serif text-base leading-relaxed text-muted-foreground">
          {story.short}
        </p>
      )}
      <Coverage story={story} names={2} className="mt-2.5" />
    </article>
  )
}

/** Headline and a small picture: the rest of a section. */
export function CompactStory({ story, onOpen }: { story: FrontPageStory; onOpen: OpenStory }) {
  return (
    <article className="group relative flex items-start gap-4 border-t py-4">
      <div className="min-w-0 flex-1">
        <Headline story={story} onOpen={onOpen} className="text-[17px] leading-snug" />
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
          <Coverage story={story} />
          <Kicker story={story} showTopic={false} />
        </div>
      </div>
      <StoryImage images={story.images} sizes="112px" className="w-24 shrink-0 sm:w-28" />
    </article>
  )
}
