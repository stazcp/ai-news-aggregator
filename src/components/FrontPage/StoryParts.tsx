'use client'

import { useMemo, useState, type ReactNode } from 'react'
import type { FrontPageReport, FrontPageStory } from '@/lib/homepage/frontPage'
import { markOwnWords } from '@/lib/homepage/headlines'
import { posterType } from '@/lib/homepage/posterType'
import { cn } from '@/lib/utils'
import { Photo } from './StoryImage'

/** The three grounds a poster can have, so that several in a row still differ. */
export const GROUNDS = [
  'bg-hot text-background',
  'rings text-foreground',
  'bg-foreground text-background',
]

/** Words that fill the space a picture would have. */
export function Poster({
  text,
  shape,
  ground,
  print,
  beside,
  below,
  className,
}: {
  text: ReactNode & string
  /** The height of the room for the words, divided by its width. */
  shape: number
  ground: string
  /** A small picture, above the words or beside them. */
  print?: ReactNode
  beside?: boolean
  below?: ReactNode
  className?: string
}) {
  const size = posterType(text, shape)
  return (
    <span className={cn('absolute inset-0 flex flex-col gap-2 p-3.5', ground, className)}>
      <span className={cn('flex min-h-0 flex-1 gap-3', beside ? 'flex-row-reverse' : 'flex-col')}>
        {print}
        <span className="[container-type:size] flex min-h-0 min-w-0 flex-1 items-end">
          <span
            className="display block w-full leading-[1.06] tracking-normal"
            // In a flatter box than planned for, the height sets the size
            style={{
              fontSize: `min(${size * 100}cqi, ${(size / shape) * 100}cqb)`,
            }}
          >
            {text}
          </span>
        </span>
      </span>
      {below && <span className="text-sm leading-tight font-semibold">{below}</span>}
    </span>
  )
}

/** The two reports a story compares; empty when its outlets all say the same. */
export const sidesOf = (story: FrontPageStory) =>
  story.sides.flatMap(({ report, image }) => {
    const found = story.reports[report]
    return found ? [{ report: found, image }] : []
  })

/** Two outlets' headlines facing each other, in place of a picture. */
export function FacingPosters({ reports }: { reports: FrontPageReport[] }) {
  return reports.map((report, i) => (
    <span key={report.url} className="relative block min-h-0">
      <Poster
        text={report.title}
        shape={0.34}
        ground={GROUNDS[i]}
        below={report.outlet}
        className="px-4"
      />
    </span>
  ))
}

/** How two outlets put it: each one's own picture when both sent one, and its headline. */
export function Sides({
  story,
  sizes,
  className,
}: {
  story: FrontPageStory
  sizes: string
  className?: string
}) {
  const sides = useMemo(() => {
    const found = sidesOf(story)
    const marked = markOwnWords(found.map(({ report }) => report.title))
    return found.map((side, i) => ({ ...side, parts: marked[i] }))
  }, [story])
  const [failed, setFailed] = useState(false)
  if (sides.length < 2) return null
  return (
    <ul className={cn('grid grid-cols-2 gap-[3px]', className)}>
      {sides.map(({ report, image, parts }) => (
        <li key={report.url} className="flex bg-card">
          <a
            href={report.url}
            target="_blank"
            rel="noopener noreferrer"
            className="flex min-w-0 flex-1 flex-col -outline-offset-2 hover:bg-muted"
          >
            {image && !failed && (
              <span className="relative block aspect-[4/3] w-full overflow-hidden bg-muted">
                <Photo url={image} sizes={sizes} onError={() => setFailed(true)} />
              </span>
            )}
            <span className="block p-3">
              <span className="block text-sm leading-tight font-semibold text-hot">
                {report.outlet}
              </span>
              <span className="mt-1 block text-[1.0625rem] leading-[1.28] font-medium [overflow-wrap:anywhere]">
                {parts.map(({ text, own }, i) =>
                  own ? (
                    <span
                      key={i}
                      className="underline decoration-hot decoration-2 underline-offset-[3px]"
                    >
                      {text}
                    </span>
                  ) : (
                    text
                  )
                )}
              </span>
              <span className="sr-only"> (opens in a new tab)</span>
            </span>
          </a>
        </li>
      ))}
    </ul>
  )
}
