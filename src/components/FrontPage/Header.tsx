'use client'

import { useEffect, useRef } from 'react'
import type { FrontPage } from '@/lib/homepage/frontPage'
import { cn } from '@/lib/utils'
import { isModified } from './StoryLink'
import { TimeAgo } from './time'
import { useLinkTo } from './useUrlParam'
import type { FrontPageView } from './views/types'

export function Header({
  page,
  views,
  active,
  topic,
  onSelectView,
}: {
  page?: FrontPage
  views: FrontPageView[]
  active: FrontPageView
  topic: string
  onSelectView: (id: string) => void
}) {
  return (
    <header>
      <div className="gutter flex flex-wrap items-center justify-between gap-x-3 gap-y-2 py-4">
        <p className="text-lg leading-tight font-bold">AI News Aggregator</p>
        <div className="flex items-center gap-5">
          {page && (
            <span className="readout hidden sm:inline">
              Updated <TimeAgo iso={page.lastUpdated} />
            </span>
          )}
          <div role="group" aria-label="View" className="flex border border-line">
            {views.map(({ id, label }) => (
              <button
                key={id}
                type="button"
                aria-pressed={id === active.id}
                onClick={() => onSelectView(id)}
                className="h-10 cursor-pointer px-3 font-bold hover:text-hot aria-pressed:bg-hot aria-pressed:text-background"
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>
      <div className="gutter pt-5 pb-6 sm:pt-9 sm:pb-8">
        <h1 className="display max-w-[12ch] text-[clamp(2.6rem,12vw,6rem)] text-balance sm:max-w-none">
          {topic || active.title}
        </h1>
        {page && page.stories.length > 0 && (
          <p className="mt-3 max-w-[62ch] text-lg leading-snug text-pretty text-muted-foreground sm:mt-4">
            {active.intro(page)}
          </p>
        )}
      </div>
    </header>
  )
}

function TopicLink({
  topic,
  current,
  onSelect,
}: {
  topic: string
  current: boolean
  onSelect: (topic: string) => void
}) {
  const href = useLinkTo('topic', topic)
  return (
    <a
      href={href}
      aria-current={current ? 'page' : undefined}
      onClick={(event) => {
        if (isModified(event)) return
        event.preventDefault()
        onSelect(topic)
      }}
      className={cn(
        'flex h-12 items-center border-b-4 border-transparent pt-1 font-bold -outline-offset-2',
        current ? 'border-b-hot' : 'text-muted-foreground hover:text-foreground'
      )}
    >
      {topic || 'Top stories'}
    </a>
  )
}

export function TopicNav({
  topics,
  active,
  onSelect,
}: {
  topics: string[]
  active: string
  onSelect: (topic: string) => void
}) {
  const activeRef = useRef<HTMLLIElement>(null)
  // A topic opened from a link can sit outside the visible part of the row
  useEffect(() => {
    if (active) activeRef.current?.scrollIntoView?.({ block: 'nearest', inline: 'center' })
  }, [active])

  return (
    <nav aria-label="Topics" className="sticky top-0 z-20 border-y bg-background">
      <ul className="gutter no-scrollbar flex gap-5 overflow-x-auto">
        {['', ...topics].map((topic) => (
          <li key={topic} ref={topic === active ? activeRef : undefined} className="shrink-0">
            <TopicLink topic={topic} current={topic === active} onSelect={onSelect} />
          </li>
        ))}
      </ul>
    </nav>
  )
}
