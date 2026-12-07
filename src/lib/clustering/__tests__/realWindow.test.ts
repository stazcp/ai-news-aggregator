import fixture from './fixtures/window-2026-11-30.json'
import { mergeClustersByEmbedding } from '../embeddingMerge'
import { MergeJudge } from '../mergeJudge'
import { withholdRoundupVectors } from '../deterministicClusters'
import { dropContainedStories, rankStories, type RankInput } from '@/lib/homepage/storyRanking'
import { matchClustersToStories, vetFoldMembers } from '@/lib/evidence/clusterPersist'

// Real data captured read-only from the production window ending
// 2026-11-30T05:20Z: headlines, outlet slugs, timestamps and MiniLM chunk-0
// vectors (rounded to 4 decimals), with the TF-IDF fragments the clustering
// produced for them and the token document frequencies of the full window.
interface FixtureArticle {
  title: string
  source: string
  publishedAt: string
  vector?: number[]
}
const articles = fixture.articles as Record<string, FixtureArticle>
const fragments = fixture.fragments as Record<string, string[][]>
const stories = fixture.stories as Record<string, string[]>
const ANCHOR = Date.parse(fixture.anchor)
const tokenDf = new Map(Object.entries(fixture.tokenDf as Record<string, number>))

const vectors = new Map(
  Object.entries(articles)
    .filter(([, a]) => a.vector)
    .map(([id, a]) => [id, Float32Array.from(a.vector!)])
)
const headlineOf = (id: string) => articles[id]?.title ?? ''

/** The embedding merge over some fragments, as the ingest runs it (roundup vectors withheld). */
function merge(groups: string[][], judge: MergeJudge | null = null) {
  const ids = groups.flat()
  return mergeClustersByEmbedding(
    groups.map((g) => ({ clusterTitle: headlineOf(g[0]), articleIds: g })),
    [...ids].sort((a, b) => Date.parse(articles[b].publishedAt) - Date.parse(articles[a].publishedAt)),
    {
      vectorOf: withholdRoundupVectors((id) => vectors.get(id), headlineOf),
      publishedAtOf: (id) => Date.parse(articles[id].publishedAt),
      headlineOf,
      outletOf: (id) => articles[id].source,
    },
    { tokenDf, windowSize: fixture.windowSize, judge }
  )
}
const story = (id: string, ids: string[]): RankInput => ({
  id,
  title: headlineOf(ids[0]),
  memberIds: ids,
  members: ids.map((m) => ({
    id: m,
    source: articles[m].source,
    title: articles[m].title,
    publishedAt: Date.parse(articles[m].publishedAt),
  })),
})
const order = (rows: { id: string }[]) => rows.map((r) => r.id)

describe('merging on the real window', () => {
  it('joins the Spain election fragments into one cluster', async () => {
    const { clusters } = await merge(fragments.spain)
    expect(clusters).toHaveLength(1)
    expect(clusters[0].articleIds).toHaveLength(fragments.spain.flat().length)
  })

  it('joins the Huang/Nvidia fragments on title evidence in the band', async () => {
    const { clusters, log } = await merge(fragments.huang)
    expect(clusters).toHaveLength(1)
    // at least one of the joins was in the band, allowed by shared title tokens
    const band = log.filter((e) => e.kind === 'merge' && e.evidence)
    expect(band.length).toBeGreaterThan(0)
    // "jensen huang" counts as one entity unit, not two tokens
    const units = band.flatMap((e) => e.evidence ?? [])
    expect(units.some((u) => u.split(' ').includes('huang') && u.split(' ').includes('jensen'))).toBe(true)
  })

  it('keeps the Samara plant strike, the Novoshakhtinsk refinery strike and the drone tally apart', async () => {
    const { clusters } = await merge([...fragments.samara, ...fragments.novoshakhtinsk, ...fragments.drones])
    expect(clusters).toHaveLength(3)
  })

  it('keeps an NFL weekly roundup apart from one game', async () => {
    expect((await merge(fragments.nfl)).clusters).toHaveLength(2)
  })

  it('never merges or attaches shopping roundups, so no deals blob forms', async () => {
    const { clusters, stats } = await merge(fragments.deals)
    expect(stats.merges + stats.attached + stats.seeded).toBe(0)
    expect(clusters).toHaveLength(fragments.deals.length)
  })
})

describe('ranking the real window', () => {
  it('ranks deal roundups below every news story', () => {
    const ranked = rankStories(
      [
        ...fragments.deals.map((ids, i) => story(`deals-${i}`, ids)),
        story('gaza', stories.gaza),
        story('alaska', stories.alaska),
        story('la-fresh', stories.laQuakeFresh),
      ],
      ANCHOR
    )
    expect(order(ranked).slice(0, 3)).toEqual(expect.arrayContaining(['gaza', 'alaska', 'la-fresh']))
    expect(ranked.filter((r) => r.roundup).map((r) => r.id).sort()).toEqual(['deals-0', 'deals-1', 'deals-2'])
  })

  it('puts a fresh broad story above a day-old story kept alive by a trickle', () => {
    // LA quake: 14 outlets 11-36h old, plus three fresh trickle articles.
    // The old rank (ln(1 + outlets) x decay of the 3rd-newest member) put it
    // first: ln(1 + 16) x 0.5^(4.2/12) = 2.22 against Gaza's 1.89.
    const trickle = story('la-quake', [...stories.laQuake, ...stories.laQuakeFresh])
    const ranked = rankStories([trickle, story('gaza', stories.gaza)], ANCHOR)
    expect(order(ranked)).toEqual(['gaza', 'la-quake'])
  })

  it('does not let an aggregator reprint refresh a story', () => {
    const crypto = story('crypto', stories.crypto)
    const original = crypto.members.reduce((a, b) => (a.publishedAt <= b.publishedAt ? a : b))
    const reprint = { id: 'ev-reprint', source: 'yahoo', title: original.title.toUpperCase(), publishedAt: ANCHOR }
    const withReprint = { ...crypto, memberIds: [...crypto.memberIds, reprint.id], members: [...crypto.members, reprint] }
    const [before] = rankStories([crypto], ANCHOR)
    const [after] = rankStories([withReprint], ANCHOR)
    expect(after.rankScore).toBeCloseTo(before.rankScore, 10)
    expect(after.newestAt).toBe(before.newestAt)
  })

  it('shows the larger story in the slot of a fresh fragment it contains', () => {
    const fragment = story('la-fresh', stories.laQuakeFresh)
    const full = story('la-full', [...stories.laQuake, ...stories.laQuakeFresh])
    const shown = dropContainedStories([story('alaska', stories.alaska), fragment, story('gaza', stories.gaza), full])
    expect(order(shown)).toEqual(['alaska', 'la-full', 'gaza'])
  })
})

describe('story matching and folds on the real window', () => {
  it('needs two shared articles to reuse a story id', () => {
    const [giantsA, giantsB] = fragments.nfl[1]
    const existing = [{ id: 'st-giants', memberIds: [giantsA, giantsB] }]
    const oneShared = [{ index: 0, memberIds: [giantsA, ...fragments.nfl[0]] }]
    const twoShared = [{ index: 0, memberIds: [giantsA, giantsB, ...fragments.nfl[0]] }]
    expect(matchClustersToStories(oneShared, existing).size).toBe(0)
    expect(matchClustersToStories(twoShared, existing).get(0)).toBe('st-giants')
  })

  it('copies only loser members close to the winner: the newscast and the studio flood stay out', () => {
    const winner = [...stories.laQuake, ...stories.laQuakeFresh]
    const copy = vetFoldMembers(winner, stories.quakeLoser, (id) => vectors.get(id))
    const titles = copy.map(headlineOf)
    expect(titles).not.toContain('11/28: CBS Weekend News')
    expect(titles.some((t) => t.startsWith('Universal Studios'))).toBe(false)
    expect(titles).toEqual(expect.arrayContaining(['Los Angeles hit by magnitude 5.0 earthquake and multiple aftershocks']))
  })

  it('never copies a member without a stored vector', () => {
    const [withVector] = stories.quakeLoser
    expect(vetFoldMembers(stories.laQuake, [withVector], () => undefined)).toEqual([])
  })
})
