import type { FrontPageReport, FrontPageStory } from './frontPage'

/*
 * What a story's own headlines say about it, worked out without AI: the shortest
 * way an outlet put it, and the headlines that tell it most differently.
 */

const STOP = new Set(
  ('a an and are as at be been but by for from had has have he her his how if in into is it its ' +
    'more new of off on or our out over says say said she so than that the their them they this ' +
    'to us was we were what when where which who why will with you your after before amid ' +
    'about against could would may might can live update updates watch video exclusive report ' +
    'reports now here just via').split(' ')
)
// Republishes other outlets' headlines with their names attached
const NOT_AN_OUTLETS_OWN_WORDS = new Set(['Techmeme', 'AllSides'])
const MAX_LENGTH = 120
/** Headlines further apart than this can tell of different facts. */
const STAGE_MS = 6 * 3_600_000
/** Below this difference, two headlines are the same one with a word changed. */
const MIN_GAP = 0.25

const WORD = /[\p{L}\p{N}$€£][\p{L}\p{N}.,$€£%'’-]*/gu

const NUMBERS = 'one two three four five six seven eight nine ten'.split(' ')
const AMOUNT = /^([$€£]?\d[\d.,]*)-?(m|mn|million|b|bn|billion|tn|trillion)$/
const UNITS: Record<string, string> = { m: 'million', b: 'billion', t: 'trillion' }

/**
 * What a word is compared by, so that spelling is not taken for a different
 * telling: "Snap's" is snap, "harms" harm, "two" 2, "$500M" $500 and million.
 * Nothing for a word that says nothing by itself.
 */
function wordKeys(raw: string): string[] {
  const word = raw
    .toLowerCase()
    .replace(/’/g, "'")
    .replace(/[.,'-]+$/, '')
    .replace(/'s$/, '')
  const amount = word.match(AMOUNT)
  if (amount) return [amount[1], UNITS[amount[2][0]]]
  if (NUMBERS.includes(word)) return [String(NUMBERS.indexOf(word) + 1)]
  if (STOP.has(word) || (word.length < 2 && !/\d/.test(word))) return []
  if (word.length > 4 && word.endsWith('ies')) return [`${word.slice(0, -3)}y`]
  return [word.length > 3 && /[^su]s$/.test(word) ? word.slice(0, -1) : word]
}

/** The words that say what a headline is about. */
const tellingWords = (title: string) =>
  new Set((title.match(WORD) ?? []).flatMap(wordKeys))

/** Each outlet's newest headline in its own words, newest first. */
function ownHeadlines(story: FrontPageStory): FrontPageReport[] {
  const seen = new Set<string>()
  return story.reports.filter((report) => {
    if (seen.has(report.outlet) || NOT_AN_OUTLETS_OWN_WORDS.has(report.outlet)) return false
    if (report.title.length > MAX_LENGTH) return false
    seen.add(report.outlet)
    return true
  })
}

/** 0 for the same words, 1 for none in common. */
function difference(a: Set<string>, b: Set<string>): number {
  let shared = 0
  for (const word of a) if (b.has(word)) shared++
  return 1 - shared / (a.size + b.size - shared || 1)
}

interface Candidate {
  report: FrontPageReport
  words: Set<string>
}

/**
 * The story's headlines, most typical first. One that shares nothing with what
 * most outlets wrote is about something else, and is left out.
 */
function onTopic(story: FrontPageStory): Candidate[] {
  const all = ownHeadlines(story).map((report) => ({ report, words: tellingWords(report.title) }))
  const uses = new Map<string, number>()
  for (const { words } of all) for (const word of words) uses.set(word, (uses.get(word) ?? 0) + 1)
  const common = [...uses].filter(([, n]) => n >= Math.max(2, all.length / 3)).map(([word]) => word)
  const need = Math.min(2, common.length)
  const shared = all.filter(({ words }) => common.filter((word) => words.has(word)).length >= need)
  const pool = shared.length >= 2 ? shared : all
  return pool
    .map((item) => ({
      item,
      apart: pool.reduce((sum, other) => sum + difference(item.words, other.words), 0),
    }))
    .sort((a, b) => a.apart - b.apart)
    .map(({ item }) => item)
}

/**
 * Headlines from the same stage of the story. Set beside a newer one, an old
 * headline ("2 dead", then "8 dead") would pass for a different telling.
 */
function sameStage(story: FrontPageStory): Candidate[] {
  const all = onTopic(story)
  const newest = Math.max(...all.map(({ report }) => Date.parse(report.at)))
  return all.filter(({ report }) => !(newest - Date.parse(report.at) > STAGE_MS))
}

/**
 * Up to `count` headlines from different outlets, chosen for how differently
 * they are worded: from each other, and from `shown` when a headline is already
 * on screen. Without one, the first is the most typical.
 */
export function contrastingHeadlines(
  story: FrontPageStory,
  count: number,
  shown?: string
): FrontPageReport[] {
  const pool = sameStage(story)
  if (pool.length === 0) return story.reports.slice(0, 1)
  const chosen = shown ? [] : [pool[0]]
  const seen = shown ? [tellingWords(shown)] : [pool[0].words]
  while (chosen.length < Math.min(count, pool.length)) {
    const [next] = pool
      .map((item) => ({
        item,
        gap: Math.min(...seen.map((words) => difference(item.words, words))),
      }))
      .sort((a, b) => b.gap - a.gap)
    if (next.gap < MIN_GAP) break
    chosen.push(next.item)
    seen.push(next.item.words)
  }
  return chosen.map(({ report }) => report)
}

const NEGATION = /\b(no|not|never|without|\p{L}+n['’]t)\b/iu

/**
 * The shortest headline that says what the story's title says, for tight
 * spaces. It may leave words out but not bring its own: one new word is enough
 * to say the opposite ("access cut", "access restored").
 */
export function briefHeadline(story: FrontPageStory): string {
  const title = tellingWords(story.title)
  return onTopic(story)
    .filter(
      ({ report, words }) =>
        words.size >= 3 &&
        [...words].every((word) => title.has(word)) &&
        NEGATION.test(report.title) === NEGATION.test(story.title)
    )
    .reduce((best, { report }) => (report.title.length < best.length ? report.title : best), story.title)
}

export interface HeadlinePart {
  text: string
  /** Wording that none of the other headlines uses. */
  own: boolean
}

/** Each headline cut into the wording it shares with the others and its own. */
export function markOwnWords(titles: string[]): HeadlinePart[][] {
  // With nothing to compare it to, a headline is all its own
  if (titles.length === 1) return [[{ text: titles[0], own: true }]]
  const words = titles.map(tellingWords)
  return titles.map((title, i) => {
    const isOwn = (key: string) => !words.some((other, j) => j !== i && other.has(key))
    const parts: HeadlinePart[] = []
    let from = 0
    // Small words between two of its own belong to them: "children under 15"
    const add = (text: string, own: boolean) => {
      if (!text) return
      const last = parts.at(-1)
      if (last?.own === own) last.text += text
      else parts.push({ text, own })
    }
    let gapIsSmall = false
    for (const match of title.matchAll(WORD)) {
      const keys = wordKeys(match[0])
      const gap = title.slice(from, match.index)
      from = match.index + match[0].length
      if (keys.length === 0) {
        add(gap + match[0], false)
        continue
      }
      const own = keys.some(isOwn)
      add(gap, false)
      const [before, between] = parts.slice(-2)
      if (own && gapIsSmall && before?.own && between && !between.own) {
        parts.splice(-2, 2, { text: before.text + between.text, own: true })
      }
      add(match[0], own)
      gapIsSmall = own
    }
    add(title.slice(from), false)
    return parts
  })
}
