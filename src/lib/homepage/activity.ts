import type { FrontPageStory } from './frontPage'

const HOUR_MS = 3_600_000
const MIN_HOURS = 6
const MAX_HOURS = 48

/**
 * How many reports came in each hour, oldest first, up to `until` (the page's
 * last update). Covers the story from its first report, within limits that keep
 * a short story readable and a long one from turning into hairlines.
 */
export function reportsPerHour(story: FrontPageStory, until: string): number[] {
  const end = Date.parse(until)
  const ages = story.reports
    .map((report) => Math.max(0, Math.floor((end - Date.parse(report.at)) / HOUR_MS)))
    .filter((age) => age < MAX_HOURS)
  const hours = new Array<number>(Math.max(MIN_HOURS, ...ages.map((age) => age + 1))).fill(0)
  for (const age of ages) hours[hours.length - 1 - age]++
  return hours
}
