import type { FrontPageStory } from '../frontPage'
import { briefHeadline, contrastingHeadlines, markOwnWords } from '../headlines'

function story(title: string, reports: [outlet: string, headline: string, at?: string][]): FrontPageStory {
  return {
    id: 'st-1',
    title,
    short: '',
    summary: '',
    topic: 'World',
    updatedAt: '2026-12-30T10:00:00.000Z',
    outletCount: new Set(reports.map(([outlet]) => outlet)).size,
    reports: reports.map(([outlet, headline, at = '2026-12-30T10:00:00.000Z'], i) => ({
      outlet,
      title: headline,
      url: `https://example.com/${i}`,
      at,
    })),
    images: [],
    sides: [],
    relatedIds: [],
  }
}

const snap = story('Snap faces payout over youth addiction claims', [
  ['CNBC', 'Snap agrees to pay up to $500 million in settlement with states'],
  ['CNBC', 'Snap shares jump on settlement with states'],
  ['Bloomberg', 'Snap reaches $500 million settlement with states over child harms'],
  ['The Verge', 'Snapchat will add a 90-minute limit for teens in Snap settlement with states'],
  ['Techmeme', 'Snap settles with states (Sara Fischer/Axios)'],
  ['Variety', 'Harry Potter breaks ratings records'],
])

describe('contrastingHeadlines', () => {
  it('uses each outlet once, in its own words, and skips what is about something else', () => {
    const outlets = contrastingHeadlines(snap, 4).map((r) => r.outlet)
    expect([...outlets].sort()).toEqual(['Bloomberg', 'CNBC', 'The Verge'])
  })

  it('prefers the wording furthest from a headline already shown', () => {
    const shown = 'Snap reaches $500 million settlement with states over child harms'
    expect(contrastingHeadlines(snap, 1, shown)[0].outlet).toBe('The Verge')
  })

  it('never repeats the same words', () => {
    const same = story('Pope adopts puppy', [
      ['AP', 'Pope adopts a puppy named Max'],
      ['PBS', 'Pope adopts puppy named Max'],
    ])
    expect(contrastingHeadlines(same, 4)).toHaveLength(1)
  })

  it('does not set an outdated headline beside a newer one', () => {
    const collapse = story('Building collapse toll rises', [
      ['Euronews', 'Building collapse death toll rises to eight', '2026-12-30T07:22:00.000Z'],
      ['BBC', 'Eight dead in building collapse', '2026-12-30T05:00:00.000Z'],
      ['UPI', '2 dead, 10 missing in building collapse', '2026-12-29T09:00:00.000Z'],
    ])
    expect(contrastingHeadlines(collapse, 4).map((r) => r.outlet).sort()).toEqual(['BBC', 'Euronews'])
  })

  it('falls back to the newest report when no headline qualifies', () => {
    const only = story('Snap settles', [['Techmeme', 'Snap settles (Axios)']])
    expect(contrastingHeadlines(only, 4).map((r) => r.outlet)).toEqual(['Techmeme'])
  })
})

describe('briefHeadline', () => {
  it('takes a shorter headline that says the same', () => {
    const s = story('Google says a hacker stole code from two Gemini AI models in a data breach', [
      ['MacRumors', 'Hacker stole Google Gemini AI code'],
      ['BBC', 'Google says hacker stole code from two Gemini AI models'],
    ])
    expect(briefHeadline(s)).toBe('Hacker stole Google Gemini AI code')
  })

  it('never says the opposite of the title', () => {
    const musk = story('Musk says he cut off Anthropic access at SpaceX and Tesla after dispute', [
      ['Bloomberg', 'Musk says SpaceX Anthropic access restored after dispute'],
      ['CNBC', 'Musk did not cut off Anthropic access'],
    ])
    expect(briefHeadline(musk)).toBe(musk.title)
  })

  it('keeps the title when the shorter ones say something else', () => {
    const s = story('Santos goalkeeper Diogenes dies after boating accident that killed three others', [
      ['Sky News', 'Goalkeeper missing after boating accident'],
      ['BBC', 'Search for missing goalkeeper after boating accident in Rio'],
    ])
    expect(briefHeadline(s)).toBe(s.title)
  })
})

describe('markOwnWords', () => {
  const ownWords = (titles: string[]) =>
    markOwnWords(titles).map((parts) => parts.filter((p) => p.own).map((p) => p.text))

  it.each([
    [['Crash kills 5', 'Crash kills 8'], [['5'], ['8']]],
    [['Senator found guilty', 'Senator found not guilty'], [[], ['not']]],
    [['Two dead in crash', '2 dead in crash'], [[], []]],
    [['Snap to pay $500M over harm', 'Snap to pay $500 million over harms'], [[], []]],
  ])('sees through spelling but not through facts: %j', (titles, own) => {
    expect(ownWords(titles)).toEqual(own)
  })

  it('marks what only one headline says, and loses no text', () => {
    const titles = ['Snap to pay $350 million over addiction', 'Snap to pay $500 million over child safety']
    const marked = markOwnWords(titles)
    expect(marked.map((parts) => parts.map((p) => p.text).join(''))).toEqual(titles)
    const own = marked.map((parts) => parts.filter((p) => p.own).map((p) => p.text))
    expect(own).toEqual([['$350', 'addiction'], ['$500', 'child safety']])
  })
})
