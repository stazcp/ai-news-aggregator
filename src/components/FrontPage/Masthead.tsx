'use client'

import { useEffect, useRef } from 'react'
import type { FrontPage } from '@/lib/homepage/frontPage'
import { cn } from '@/lib/utils'
import { plural } from './Coverage'
import { TimeAgo, Today } from './time'

export function Masthead({ page }: { page?: FrontPage }) {
  return (
    <header className="border-b-2 border-foreground pt-5 pb-5 sm:pt-7">
      <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 text-sm text-muted-foreground">
        <Today />
        {page && (
          <span>
            Updated <TimeAgo iso={page.lastUpdated} />
          </span>
        )}
      </div>
      <h1 className="mt-2 text-[2rem] font-extrabold leading-none tracking-[-0.03em] sm:text-5xl">
        AI News Aggregator
      </h1>
      <p className="mt-3 max-w-[62ch] text-base leading-relaxed sm:text-lg">
        The news without the repeats. When many outlets report the same event, you get one short
        summary and a link to every report.
        {page && page.stories.length > 0 && (
          <span className="text-muted-foreground">
            {' '}
            Right now: {plural(page.stories.length, 'story', 'stories')} from{' '}
            {plural(page.reportCount, 'report')} by {plural(page.outletCount, 'outlet')}.
          </span>
        )}
      </p>
    </header>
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
  const activeRef = useRef<HTMLAnchorElement>(null)
  // A topic opened from a link can sit outside the visible part of the row
  useEffect(() => {
    if (active) activeRef.current?.scrollIntoView?.({ block: 'nearest', inline: 'center' })
  }, [active])

  return (
    <nav aria-label="Topics" className="sticky top-0 z-20 -mx-4 border-b bg-background sm:mx-0">
      <ul className="no-scrollbar flex overflow-x-auto px-4 sm:px-0">
        {['', ...topics].map((topic) => {
          const current = topic === active
          return (
            <li key={topic} className="mr-6 shrink-0">
              <a
                ref={current ? activeRef : undefined}
                href={topic ? `/?topic=${encodeURIComponent(topic)}` : '/'}
                aria-current={current ? 'page' : undefined}
                onClick={(event) => {
                  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
                  event.preventDefault()
                  onSelect(topic)
                }}
                className={cn(
                  'flex min-h-11 items-center border-b-[3px] text-[15px] -outline-offset-2',
                  current
                    ? 'border-foreground font-bold'
                    : 'border-transparent text-muted-foreground hover:text-foreground'
                )}
              >
                {topic || 'Top stories'}
              </a>
            </li>
          )
        })}
      </ul>
    </nav>
  )
}
