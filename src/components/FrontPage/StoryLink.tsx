'use client'

import type { CSSProperties, MouseEvent, ReactNode } from 'react'
import type { FrontPageStory } from '@/lib/homepage/frontPage'
import { useLinkTo } from './useUrlParam'

/** True for a click that should open a new tab or window instead. */
export const isModified = (event: MouseEvent) =>
  event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey

/** A real link to a story that opens it in place on a plain click. */
export default function StoryLink({
  story,
  onOpen,
  className,
  style,
  children,
}: {
  story: FrontPageStory
  onOpen: (id: string) => void
  className?: string
  style?: CSSProperties
  children: ReactNode
}) {
  const href = useLinkTo('story', story.id)
  return (
    <a
      href={href}
      onClick={(event) => {
        if (isModified(event)) return
        event.preventDefault()
        onOpen(story.id)
      }}
      className={className}
      style={style}
    >
      {children}
    </a>
  )
}
