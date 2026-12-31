import type { FrontPageStory } from '@/lib/homepage/frontPage'
import { cn } from '@/lib/utils'

const MAX_TICKS = 40

export const plural = (n: number, one: string, many = `${one}s`) =>
  `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`

/** Distinct outlet names, newest report first. */
export function outletNames(story: FrontPageStory): string[] {
  return [...new Set(story.reports.map((report) => report.outlet))]
}

/**
 * How widely a story is reported: the count, one tick per outlet, and
 * optionally who. The one highlighted thing on the page.
 */
export default function Coverage({
  story,
  names = 0,
  className,
}: {
  story: FrontPageStory
  /** How many outlets to name. */
  names?: number
  className?: string
}) {
  const named = names > 0 ? outletNames(story).slice(0, names) : []
  const others = story.outletCount - named.length
  return (
    <div className={cn('flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px]', className)}>
      <span className="rounded-[2px] bg-marker px-1 font-semibold text-marker-foreground">
        {plural(story.outletCount, 'outlet')}
      </span>
      <span
        aria-hidden
        className="outlet-ticks text-muted-foreground/70"
        style={{ width: `${Math.min(story.outletCount, MAX_TICKS) * 4}px` }}
      />
      {named.length > 0 && (
        <span className="text-muted-foreground">
          {named.join(', ')}
          {others > 0 && ` and ${plural(others, 'other')}`}
        </span>
      )}
    </div>
  )
}
