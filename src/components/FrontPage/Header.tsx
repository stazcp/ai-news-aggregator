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
        <p className="font-semibold">AI News Aggregator</p>
        <div className="flex items-center gap-5">
          {page && (
            <span className="hidden text-sm text-muted-foreground sm:inline">
              Updated <TimeAgo iso={page.lastUpdated} />
            </span>
          )}
          <div role="group" aria-label="View" className="flex rounded-lg border bg-card p-1">
            {views.map(({ id, label }) => (
              <button
                key={id}
                type="button"
                aria-pressed={id === active.id}
                onClick={() => onSelectView(id)}
                className="h-9 cursor-pointer rounded-md px-3.5 text-sm font-medium text-muted-foreground hover:text-foreground aria-pressed:bg-primary aria-pressed:text-primary-foreground"
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>
      <div className="gutter pt-6 pb-6 text-center sm:pt-10 sm:pb-7">
        <h1 className="text-[2.6rem] leading-[1.05] font-extrabold tracking-tight text-balance sm:text-6xl lg:text-7xl">
          {topic || active.title}
        </h1>
        {page && page.stories.length > 0 && (
          <p className="mx-auto mt-4 max-w-[62ch] text-lg text-balance text-muted-foreground">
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
        'flex h-11 items-center rounded-md border px-3.5 text-sm font-medium sm:h-9',
        current
          ? 'border-primary bg-primary text-primary-foreground'
          : 'border-border/60 hover:bg-card'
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
    <nav aria-label="Topics" className="sticky top-0 z-20 bg-background/95 backdrop-blur-sm">
      <ul className="gutter no-scrollbar flex gap-2 overflow-x-auto py-2.5 lg:justify-center">
        {['', ...topics].map((topic) => (
          <li key={topic} ref={topic === active ? activeRef : undefined} className="shrink-0">
            <TopicLink topic={topic} current={topic === active} onSelect={onSelect} />
          </li>
        ))}
      </ul>
    </nav>
  )
}
