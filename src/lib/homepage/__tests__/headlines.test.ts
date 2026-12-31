import type { FrontPageStory } from '../frontPage'
import { briefHeadline, contrastingHeadlines, markOwnWords } from '../headlines'

function story(title: string, reports: [string, string][]): FrontPageStory {
  return {
    id: 'st-1',
    title,
    short: '',
    summary: '',
    topic: 'World',
    updatedAt: '2026-12-30T10:00:00.000Z',
    outletCount: new Set(reports.map(([outlet]) => outlet)).size,
    reports: reports.map(([outlet, headline], i) => ({
      outlet,
      title: headline,
      url: `https://example.com/${i}`,
      at: '2026-12-30T10:00:00.000Z',
    })),
    images: [],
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

  it('keeps the title when the shorter ones say something else', () => {
    const s = story('Santos goalkeeper Diogenes dies after boating accident that killed three others', [
      ['Sky News', 'Goalkeeper missing after boating accident'],
      ['BBC', 'Search for missing goalkeeper after boating accident in Rio'],
    ])
    expect(briefHeadline(s)).toBe(s.title)
  })
})

describe('markOwnWords', () => {
  it('marks what only one headline says, and loses no text', () => {
    const titles = ['Snap to pay $350 million over addiction', 'Snap to pay $500 million over child safety']
    const marked = markOwnWords(titles)
    expect(marked.map((parts) => parts.map((p) => p.text).join(''))).toEqual(titles)
    const own = marked.map((parts) => parts.filter((p) => p.own).map((p) => p.text))
    expect(own).toEqual([['$350', 'addiction'], ['$500', 'child safety']])
  })
})
