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
        <p className="display text-sm">AI News Aggregator</p>
        <div className="flex items-center gap-5">
          {page && (
            <span className="hidden text-sm text-muted-foreground sm:inline">
              Updated <TimeAgo iso={page.lastUpdated} />
            </span>
          )}
          <div role="group" aria-label="View" className="flex border-2 border-foreground">
            {views.map(({ id, label }) => (
              <button
                key={id}
                type="button"
                aria-pressed={id === active.id}
                onClick={() => onSelectView(id)}
                className="h-10 cursor-pointer px-3 text-sm font-bold hover:text-hot aria-pressed:bg-foreground aria-pressed:text-background"
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>
      <div className="gutter pt-6 pb-6 sm:pt-12 sm:pb-9">
        <h1 className="display text-[clamp(2.35rem,10.6vw,7.25rem)] leading-[0.92]">
          {topic || (
            <>
              <span className="block text-muted-foreground">{active.title[0]} </span>
              <span className="block">{active.title[1]}</span>
            </>
          )}
        </h1>
        {page && page.stories.length > 0 && (
          <p className="mt-5 max-w-[58ch] text-lg text-pretty text-muted-foreground sm:mt-7">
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
        'flex h-12 items-center border-b-4 border-transparent pt-1 text-[0.95rem] font-bold -outline-offset-2',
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
      <ul className="gutter no-scrollbar flex gap-6 overflow-x-auto">
        {['', ...topics].map((topic) => (
          <li key={topic} ref={topic === active ? activeRef : undefined} className="shrink-0">
            <TopicLink topic={topic} current={topic === active} onSelect={onSelect} />
          </li>
        ))}
      </ul>
    </nav>
  )
}
