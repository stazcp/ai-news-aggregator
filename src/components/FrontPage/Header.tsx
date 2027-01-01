'use client'

import { useEffect, useRef } from 'react'
import type { FrontPage } from '@/lib/homepage/frontPage'
import { cn, plural } from '@/lib/utils'
import { isModified } from './StoryLink'
import ThemePicker from './ThemePicker'
import { TimeAgo } from './time'
import { linkTo } from './useUrlParam'

export function Header({ page, topic }: { page?: FrontPage; topic: string }) {
  return (
    <header className="gutter pb-3">
      <div className="flex items-center justify-between gap-3 py-2">
        <p className="display text-lg">AI News Aggregator</p>
        <ThemePicker />
      </div>
      <div className="flex items-baseline justify-between gap-6 leading-snug">
        <div>
          <h1 className="inline font-semibold">
            {topic ? `${topic} in photos.` : 'The day in photos.'}
          </h1>
          {page && page.stories.length > 0 && (
            <p className="inline text-muted-foreground">
              {' '}
              Open one to see how {plural(page.outletCount, 'outlet')} tell it.
            </p>
          )}
        </div>
        {page && (
          <p className="hidden shrink-0 text-sm text-muted-foreground sm:block">
            Updated <TimeAgo iso={page.lastUpdated} />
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
  const href = linkTo('topic', topic)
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
    if (active)
      activeRef.current?.scrollIntoView?.({
        block: 'nearest',
        inline: 'center',
      })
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
