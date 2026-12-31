import { useMemo } from 'react'
import type { FrontPageStory } from '@/lib/homepage/frontPage'
import { contrastingHeadlines, markOwnWords } from '@/lib/homepage/headlines'
import { cn, plural } from '@/lib/utils'
import { TimeAgo } from './time'

/** A story's figures on one line, as on an instrument. */
export function Readout({
  story,
  showTopic = true,
  className,
}: {
  story: FrontPageStory
  showTopic?: boolean
  className?: string
}) {
  return (
    <p className={cn('readout', className)}>
      <span className="font-semibold text-hot">{plural(story.outletCount, 'outlet')}</span>
      {' · '}
      {plural(story.reports.length, 'report')}
      {showTopic && ` · ${story.topic}`}
      {' · '}
      <TimeAgo iso={story.updatedAt} />
    </p>
  )
}

/** Outlets' headlines on a split screen: own wording bright, shared wording dimmed. */
export function SplitScreen({
  story,
  count,
  besides,
  className,
}: {
  story: FrontPageStory
  count: number
  /** A headline already on screen, to differ from. */
  besides?: string
  /** Sets the columns. */
  className?: string
}) {
  const quotes = useMemo(() => {
    const reports = contrastingHeadlines(story, count, besides)
    const marked = markOwnWords(reports.map((r) => r.title))
    return reports.map((report, i) => ({ report, parts: marked[i] }))
  }, [story, count, besides])
  return (
    <ul className={cn('grid gap-px bg-line p-px has-[>:only-child]:grid-cols-1', className)}>
      {quotes.map(({ report, parts }) => (
        <li key={report.url} className="flex bg-background">
          <a
            href={report.url}
            target="_blank"
            rel="noopener noreferrer"
            className="flex-1 p-3 -outline-offset-2 hover:bg-muted"
          >
            <span className="readout block">
              <span className="font-semibold text-hot">{report.outlet}</span>
              {' · '}
              <TimeAgo iso={report.at} />
            </span>
            <span className="mt-1.5 block text-lg leading-[1.2] font-medium text-muted-foreground [overflow-wrap:anywhere]">
              {parts.map(({ text, own }, i) =>
                own ? (
                  <span key={i} className="font-bold text-foreground">
                    {text}
                  </span>
                ) : (
                  text
                )
              )}
            </span>
            <span className="sr-only"> (opens in a new tab)</span>
          </a>
        </li>
      ))}
    </ul>
  )
}
