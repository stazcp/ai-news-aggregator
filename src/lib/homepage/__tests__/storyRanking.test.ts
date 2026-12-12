import {
  BREADTH_WINDOW_HOURS,
  CONTAINMENT_HIDE_RATIO,
  PAGE_MIN_OUTLETS,
  RANK_HALF_LIFE_HOURS,
  ROUNDUP_RANK_FACTOR,
  SPORTS_CAP_MAX,
  SPORTS_CAP_TOP,
  SPORTS_BARRED_TOP,
  applyOutletFloor,
  capSportsInTop,
  countedArticles,
  dropContainedStories,
  normalizeHeadline,
  rankStats,
  rankStories,
  selectShownStories,
  type RankInput,
  type StoryMember,
} from '../storyRanking'

const ANCHOR = Date.parse('2026-11-29T12:00:00.000Z')
const hoursAgo = (h: number) => ANCHOR - h * 3_600_000
let seq = 0
const m = (source: string, h: number, title = `Headline ${++seq}`): StoryMember => ({
  id: `ev-${++seq}`,
  source,
  title,
  publishedAt: hoursAgo(h),
})
const story = (id: string, members: StoryMember[], extra: Partial<RankInput> = {}): RankInput => ({
  id,
  memberIds: members.map((x) => x.id),
  members,
  ...extra,
})
const ids = (rows: { id: string }[]) => rows.map((r) => r.id)

describe('rank formula', () => {
  it('is ln(1 + sum over outlets of 0.5^(age / half-life))', () => {
    const s = story('st', [m('a', 0), m('b', RANK_HALF_LIFE_HOURS), m('c', 2 * RANK_HALF_LIFE_HOURS)])
    expect(rankStats(s, ANCHOR).rankScore).toBeCloseTo(Math.log(1 + 1 + 0.5 + 0.25), 10)
  })

  it('rewards breadth across outlets, not article count', () => {
    const manyFromTwo = story('st-many', [
      ...Array.from({ length: 20 }, () => m('a', 1)),
      ...Array.from({ length: 20 }, () => m('b', 1)),
    ])
    const fourOutlets = story('st-broad', [m('a', 1), m('b', 1), m('c', 1), m('d', 1)])
    expect(ids(rankStories([manyFromTwo, fourOutlets], ANCHOR))).toEqual(['st-broad', 'st-many'])
    expect(rankStats(manyFromTwo, ANCHOR).outletCount).toBe(2)
  })

  it('lets a broad story fade as a whole: three trickle articles do not hold up a day-old story', () => {
    // 15 outlets 30h ago plus 3 fresh trickle articles, against 8 fresh outlets
    const trickle = story('st-trickle', [
      ...Array.from({ length: 15 }, (_, i) => m(`old-${i}`, 30)),
      m('t1', 0.5),
      m('t2', 1),
      m('t3', 1.5),
    ])
    const fresh = story('st-fresh', Array.from({ length: 8 }, (_, i) => m(`new-${i}`, 1)))
    expect(ids(rankStories([trickle, fresh], ANCHOR))).toEqual(['st-fresh', 'st-trickle'])
  })

  it(`ignores members older than ${BREADTH_WINDOW_HOURS}h`, () => {
    const s = story('st', [m('a', 1), m('b', BREADTH_WINDOW_HOURS + 1)])
    expect(rankStats(s, ANCHOR).outletCount).toBe(1)
  })

  it('treats a future-dated article as age 0, never a boost', () => {
    expect(rankStats(story('st', [m('a', -5)]), ANCHOR).rankScore).toBeCloseTo(Math.log(2), 10)
  })

  it(`multiplies a shopping roundup by ${ROUNDUP_RANK_FACTOR}`, () => {
    const deals = story('st-deals', [
      m('wired', 1, 'The 29 Very Best Amazon Black Friday Deals (2026): Up to 60% Off'),
      m('cnn', 1, 'I am obsessed with TVs. These are the 25 best Cyber Monday TV deals'),
    ])
    const news = story('st-news', [m('wired', 1, 'Spending climbs'), m('cnn', 1, 'Shoppers spent')])
    expect(rankStats(deals, ANCHOR).roundup).toBe(true)
    expect(rankStats(deals, ANCHOR).rankScore).toBeCloseTo(
      rankStats(news, ANCHOR).rankScore * ROUNDUP_RANK_FACTOR,
      10
    )
  })
})

describe('reprints', () => {
  it('normalises case, quotes, punctuation and whitespace', () => {
    expect(normalizeHeadline('  Trump’s “BIG” plan:  what  now? ')).toBe(
      normalizeHeadline("trump's \"big\" plan - what now")
    )
  })

  it('counts a headline once, at its earliest article: a reprint cannot refresh a story', () => {
    const original = [m('ap', 30, 'Quake hits Los Angeles'), m('reuters', 29, 'LA shaken by quake')]
    const before = rankStats(story('st', original), ANCHOR)
    // An aggregator re-posts AP's headline now, with different quotes and case
    const withReprint = story('st', [...original, m('yahoo', 0, 'QUAKE hits “Los Angeles”')])
    const after = rankStats(withReprint, ANCHOR)
    expect(after.rankScore).toBeCloseTo(before.rankScore, 10)
    expect(after.outletCount).toBe(2)
    expect(after.newestAt).toBe(before.newestAt)
  })

  it("counts an outlet by its newest article among the kept ones", () => {
    const s = story('st', [m('ap', 10, 'First take'), m('ap', 2, 'Second take')])
    const counted = countedArticles(s.members, ANCHOR)
    expect(counted.get('ap')!.title).toBe('Second take')
  })
})

describe('tiebreak', () => {
  it('breaks equal ranks by newest counted article, then id, whatever the input order', () => {
    const rows = [
      story('st-b', [m('x', 1), m('y', 1)]),
      story('st-c', [m('x', 0.5), m('y', 1.5)]),
      story('st-a', [m('x', 1), m('y', 1)]),
    ]
    const a = ids(rankStories(rows, ANCHOR))
    expect(a.slice(1)).toEqual(['st-a', 'st-b'])
    expect(ids(rankStories([...rows].reverse(), ANCHOR))).toEqual(a)
  })
})

describe('containment', () => {
  const card = (id: string, memberIds: string[]) => ({ id, memberIds })

  it(`hides a card at least ${CONTAINMENT_HIDE_RATIO * 100}% inside a higher-ranked card`, () => {
    const shown = dropContainedStories([
      card('st-big', ['a', 'b', 'c', 'd', 'e']),
      card('st-fragment', ['a', 'b']),
      card('st-half', ['c', 'x']),
      card('st-other', ['x', 'y', 'z']),
    ])
    expect(ids(shown)).toEqual(['st-big', 'st-other'])
  })

  it('keeps a card that overlaps by less than half', () => {
    expect(ids(dropContainedStories([card('st-a', ['a', 'b', 'c']), card('st-b', ['a', 'x', 'y'])]))).toEqual([
      'st-a',
      'st-b',
    ])
  })

  it('shows the larger story in the slot of a smaller shown card it contains', () => {
    const shown = dropContainedStories([
      card('st-top', ['q', 'r']),
      card('st-fragment', ['a', 'b']), // ranks second
      card('st-mid', ['m', 'n']),
      card('st-full', ['a', 'b', 'c', 'd', 'e']), // ranks lower, holds st-fragment
    ])
    expect(ids(shown)).toEqual(['st-top', 'st-full', 'st-mid'])
  })

  it('compares only against cards that are shown', () => {
    const shown = dropContainedStories([
      card('st-top', ['a', 'b', 'c', 'd']),
      card('st-mid', ['a', 'b', 'x', 'y']),
      card('st-low', ['x', 'y', 'q']),
    ])
    expect(ids(shown)).toEqual(['st-top', 'st-low'])
  })
})

describe('page floor and sports cap', () => {
  const s = (id: string, outletCount: number, sports = false) => ({ id, outletCount, sports })

  it(`shows only ${PAGE_MIN_OUTLETS}+ outlet stories when there are enough`, () => {
    const rows = [s('a', 2), s('b', 3), s('c', 4), s('d', 1)]
    expect(ids(applyOutletFloor(rows, 2))).toEqual(['b', 'c'])
  })

  it('fills from 2-outlet stories in rank order, never from single-outlet ones', () => {
    const rows = [s('a', 2), s('b', 3), s('c', 1), s('d', 2), s('e', 2)]
    expect(ids(applyOutletFloor(rows, 3))).toEqual(['a', 'b', 'd'])
    expect(ids(applyOutletFloor(rows, 10))).toEqual(['a', 'b', 'd', 'e'])
  })

  it(`keeps sports out of the first ${SPORTS_BARRED_TOP} and at most ${SPORTS_CAP_MAX} in the top ${SPORTS_CAP_TOP}`, () => {
    const rows = Array.from({ length: 30 }, (_, i) => s(`st-${i}`, 5, i < 6))
    const capped = capSportsInTop(rows)
    // The first three slots go to news; the best three sports cards follow
    expect(ids(capped.slice(0, 6))).toEqual(['st-6', 'st-7', 'st-8', 'st-0', 'st-1', 'st-2'])
    expect(capped.slice(0, SPORTS_CAP_TOP).filter((r) => r.sports)).toHaveLength(SPORTS_CAP_MAX)
    // Everything below position 20 keeps its rank order, deferred sport included
    expect(ids(capped.slice(SPORTS_CAP_TOP))).toEqual([
      'st-3',
      'st-4',
      'st-5',
      ...Array.from({ length: 7 }, (_, i) => `st-${23 + i}`),
    ])
    expect(capped).toHaveLength(30)
  })
})

describe('selectShownStories', () => {
  it('drops stories below the outlet floor before containment, so they cannot hide or replace a card', () => {
    const fragment = story('st-fragment', [m('ap', 1), m('reuters', 1)])
    // One outlet, but its member ids hold the whole fragment
    const lone = (id: string, h: number) => {
      const own = [m('cnn', h), m('cnn', h + 1), m('cnn', h + 2)]
      return story(id, own, { memberIds: [...fragment.memberIds, ...own.map((x) => x.id)] })
    }
    // Ranked above (would hide the fragment) and below (would take its slot)
    for (const rows of [[lone('st-lone', 0), fragment], [fragment, lone('st-lone', 20)]]) {
      const shown = selectShownStories(rows, ANCHOR, 10)
      expect(ids(shown)).toEqual(['st-fragment'])
    }
  })
})

describe('LLM kind', () => {
  const deals = [
    m('wired', 1, 'The 29 Very Best Amazon Black Friday Deals (2026): Up to 60% Off'),
    m('cnn', 1, 'I am obsessed with TVs. These are the 25 best Cyber Monday TV deals'),
  ]
  const plain = [m('ap', 1, 'Evening rundown'), m('cbs', 1, '11/28: CBS Weekend News')]

  it('downranks shopping and newscast roundups by the stored kind', () => {
    const news = rankStats(story('st-a', plain), ANCHOR)
    const roundup = rankStats(story('st-b', plain, { kind: 'newscast-roundup' }), ANCHOR)
    expect(roundup.roundup).toBe(true)
    expect(roundup.rankScore).toBeCloseTo(news.rankScore * ROUNDUP_RANK_FACTOR, 10)
    expect(rankStats(story('st-c', plain, { kind: 'shopping' }), ANCHOR).roundup).toBe(true)
  })

  it('lets the stored kind overrule the regex fallback both ways', () => {
    expect(rankStats(story('st-d', deals), ANCHOR).roundup).toBe(true)
    expect(rankStats(story('st-d', deals, { kind: 'news' }), ANCHOR).roundup).toBe(false)
    const game = story('st-e', [m('espn', 1, 'Giants withstand Richardson return')], { category: 'World News' })
    expect(rankStats(game, ANCHOR).sports).toBe(false)
    expect(rankStats({ ...game, kind: 'sports' }, ANCHOR).sports).toBe(true)
  })
})
