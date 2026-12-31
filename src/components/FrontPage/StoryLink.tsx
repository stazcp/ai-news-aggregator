'use client'

import type { MouseEvent, ReactNode } from 'react'
import type { FrontPageStory } from '@/lib/homepage/frontPage'

/** True for a click that should open a new tab or window instead. */
export const isModified = (event: MouseEvent) =>
  event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey

/** A real link to a story that opens it in place on a plain click. */
export default function StoryLink({
  story,
  onOpen,
  current,
  className,
  children,
}: {
  story: FrontPageStory
  onOpen: (id: string) => void
  /** This story is the one being shown. */
  current?: boolean
  className?: string
  children: ReactNode
}) {
  return (
    <a
      href={`/?story=${encodeURIComponent(story.id)}`}
      onClick={(event) => {
        if (isModified(event)) return
        event.preventDefault()
        onOpen(story.id)
      }}
      aria-current={current || undefined}
      className={className}
    >
      {children}
    </a>
  )
}
