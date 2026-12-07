import type { StoryCluster } from '@/types'
import {
  ATTACH_MAX_GROWTH,
  ATTACH_WITHOUT_JUDGE,
  EMBED_ATTACH_THRESHOLD,
  EMBED_AUTO_MERGE,
  EMBED_CANDIDATE_FLOOR,
  EMBED_MAX_GAP_HOURS,
  FALLBACK_ENTITY,
  FALLBACK_STRONG,
  headlineTokenList,
  headlineTokens,
  mergeClustersByEmbedding,
  parseVectorText,
  pickClusterTitle,
} from '../embeddingMerge'
import { MergeJudge, type JsonBatchCall } from '../mergeJudge'

// Synthetic unit vectors with known cosines stand in for MiniLM; the
// real-data cases live in realWindow.test.ts. The judge is a real MergeJudge
// over a fake model call that answers from event tags in the headlines
// ("[e1]"), so the prompt and the parsing are exercised too.
const T0 = Date.parse('2026-11-29T12:00:00.000Z')
const H = 3_600_000

/** A unit vector at cosine `c` from [1, 0, 0, 0], rotated toward `axis`. */
function atCosine(c: number, axis = 1): Float32Array {
  const v = [c, 0, 0, 0]
  v[axis] = Math.sqrt(1 - c * c)
  return Float32Array.from(v)
}

/** The fake model: same event when the two groups share an "[eN]" tag. */
const fakeModel = jest.fn<ReturnType<JsonBatchCall>, Parameters<JsonBatchCall>>(async (_s, user) => {
  const pairs = user.split(/\n(?=Pair \d+\n)/).filter((b) => /^Pair \d+/.test(b))
  const tags = (text: string) => new Set(text.match(/\[e\d+\]/g) ?? [])
  const answers = pairs.map((block, i) => {
    const [, a, b] = block.split(/\n[AB]:\n/)
    const ta = tags(a)
    return { pair: i + 1, same: [...tags(b)].some((t) => ta.has(t)) }
  })
  return JSON.stringify({ answers })
})
const judge = () => new MergeJudge({ call: fakeModel })

interface A {
  v?: Float32Array | null
  at?: number
  title?: string
  outlet?: string
}

function run(
  clusters: Record<string, string[]>,
  articles: Record<string, A>,
  options: { judge?: MergeJudge | null } = {}
) {
  const input: StoryCluster[] = Object.entries(clusters).map(([clusterTitle, articleIds]) => ({
    clusterTitle,
    articleIds,
  }))
  return mergeClustersByEmbedding(
    input,
    Object.keys(articles),
    {
      vectorOf: (id) => articles[id]?.v ?? undefined,
      publishedAtOf: (id) => articles[id]?.at ?? T0,
      headlineOf: (id) => articles[id]?.title ?? `untitled ${id}`,
      outletOf: (id) => articles[id]?.outlet ?? `outlet-${id}`,
    },
    options
  )
}
const sets = (clusters: StoryCluster[]) => clusters.map((c) => [...c.articleIds].sort())
/** n articles at cosine c (axis 1), tagged with event `tag` */
const many = (prefix: string, n: number, c: number, tag: string) =>
  Object.fromEntries(
    Array.from({ length: n }, (_, i) => [`${prefix}${i}`, { v: atCosine(c), title: `${prefix} story ${i} ${tag}` }])
  )

beforeEach(() => fakeModel.mockClear())

describe('candidate routing', () => {
  it(`merges small clusters at cosine >= ${EMBED_AUTO_MERGE} without a call`, async () => {
    const { clusters, stats } = await run(
      { A: ['a1'], B: ['b1'] },
      { a1: { v: atCosine(1), title: 'x [e1]' }, b1: { v: atCosine(0.95), title: 'y [e2]' } },
      { judge: judge() }
    )
    expect(sets(clusters)).toEqual([['a1', 'b1']])
    expect(stats.auto).toBe(1)
    expect(fakeModel).not.toHaveBeenCalled()
  })

  it('merges a band pair the judge confirms and keeps apart one it rejects', async () => {
    const articles = (bTag: string) => ({
      a1: { v: atCosine(1), title: `Polls close [e1]` },
      b1: { v: atCosine(0.78), title: `Results in ${bTag}` },
    })
    const yes = await run({ A: ['a1'], B: ['b1'] }, articles('[e1]'), { judge: judge() })
    expect(yes.clusters).toHaveLength(1)
    expect(yes.log[0]).toMatchObject({ kind: 'merge', reason: 'judge' })
    const no = await run({ A: ['a1'], B: ['b1'] }, articles('[e2]'), { judge: judge() })
    expect(no.clusters).toHaveLength(2)
    expect(no.stats.judgeRejected).toBeGreaterThan(0)
  })

  it('lets the judge reject even a high-cosine pair of large clusters', async () => {
    const { clusters } = await run(
      { NFL: Object.keys(many('n', 7, 1, '[e1]')), CFB: Object.keys(many('c', 7, 0.95, '[e2]')) },
      { ...many('n', 7, 1, '[e1]'), ...many('c', 7, 0.95, '[e2]') },
      { judge: judge() }
    )
    expect(clusters).toHaveLength(2)
  })

  it(`never asks about a pair below ${EMBED_CANDIDATE_FLOOR}`, async () => {
    await run(
      { A: ['a1'], B: ['b1'] },
      { a1: { v: atCosine(1), title: 'x [e1]' }, b1: { v: atCosine(0.69), title: 'y [e1]' } },
      { judge: judge() }
    )
    expect(fakeModel).not.toHaveBeenCalled()
  })

  it(`never pairs clusters more than ${EMBED_MAX_GAP_HOURS}h apart`, async () => {
    const make = async (gapHours: number) =>
      (
        await run(
          { Day1: ['d1'], Day2: ['d2'] },
          {
            d1: { v: atCosine(1), at: T0 - (gapHours + 1) * H },
            d2: { v: atCosine(0.95), at: T0 - 1 * H },
          }
        )
      ).clusters.length
    expect(await make(EMBED_MAX_GAP_HOURS + 1)).toBe(2)
    expect(await make(EMBED_MAX_GAP_HOURS - 1)).toBe(1)
  })

  it('merges transitively through confirmed pairs, never across a rejected one', async () => {
    // a~b and b~c confirmed (shared tags), a~c rejected (no shared tag)
    const { clusters } = await run(
      { A: ['a1'], B: ['b1'], C: ['c1'] },
      {
        a1: { v: atCosine(1), title: 'alpha [e1]' },
        b1: { v: atCosine(0.9), title: 'beta [e1] [e2]' },
        c1: { v: atCosine(0.78, 2), title: 'gamma [e2]' },
      },
      { judge: judge() }
    )
    // and the a+b vs c pair round two proposes is not asked again
    expect(sets(clusters)).toEqual([['a1', 'b1'], ['c1']])
  })

  it('re-evaluates the pairs a merge creates, once', async () => {
    // c is below the floor against a alone (0.69) but not against a+b
    const { clusters, stats } = await run(
      { A: ['a1'], B: ['b1'], C: ['c1'] },
      {
        a1: { v: atCosine(1), title: 'alpha [e1]' },
        b1: { v: atCosine(0.85, 2), title: 'beta [e1]' },
        c1: { v: atCosine(0.69, 2), title: 'gamma [e1]' },
      },
      { judge: judge() }
    )
    expect(sets(clusters)).toEqual([['a1', 'b1', 'c1']])
    expect(stats.merges).toBe(2)
  })
})

describe('fallback rule (no judge, call failed or ceiling reached)', () => {
  it(`merges at ${FALLBACK_STRONG} with no other evidence`, async () => {
    const { clusters } = await run(
      { A: ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7'], B: ['b1'] },
      {
        ...Object.fromEntries(['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7'].map((id) => [id, { v: atCosine(1) }])),
        b1: { v: atCosine(0.87) },
      }
    )
    expect(clusters).toHaveLength(1)
  })

  it(`needs two entity units between ${FALLBACK_ENTITY} and ${FALLBACK_STRONG}: "jensen huang" is one`, async () => {
    const pair = (bTitle: string) =>
      run(
        { A: ['a1', 'a2'], B: ['b1', 'b2'] },
        {
          a1: { v: atCosine(1), title: 'Jensen Huang faces Congress' },
          a2: { v: atCosine(1), title: 'Lawmakers grill Jensen Huang' },
          b1: { v: atCosine(0.8), title: bTitle },
          b2: { v: atCosine(0.8), title: bTitle + ' again' },
        }
      )
    expect((await pair('Jensen Huang returns to Nvidia')).clusters).toHaveLength(2)
    expect((await pair('Jensen Huang tells Congress about chips')).clusters).toHaveLength(1)
  })

  it('never counts countries or demonyms as entities', async () => {
    const { clusters } = await run(
      { Samara: ['s1'], Novoshakhtinsk: ['n1'] },
      {
        s1: { v: atCosine(1), title: 'Ukraine claims strike on Russian chemical plant in Samara' },
        n1: { v: atCosine(0.8), title: 'Ukraine says it hit Novoshakhtinsk refinery in Russia' },
      }
    )
    expect(clusters).toHaveLength(2)
  })

  it('falls back when the judge call fails', async () => {
    const failing = new MergeJudge({
      call: async () => {
        throw Object.assign(new Error('timeout'), { status: 503 })
      },
    })
    jest.spyOn(console, 'warn').mockImplementation(() => {})
    const { clusters, stats } = await run(
      { A: ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7'], B: ['b1'] },
      {
        ...Object.fromEntries(['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7'].map((id) => [id, { v: atCosine(1) }])),
        b1: { v: atCosine(0.88) },
      },
      { judge: failing }
    )
    expect(clusters).toHaveLength(1)
    expect(stats.fallbackAccepted).toBe(1)
    expect(failing.stats.failures).toBe(1)
  })
})

describe('attach and seed', () => {
  it(`attaches without a call at ${ATTACH_WITHOUT_JUDGE}; between ${EMBED_ATTACH_THRESHOLD} and that only on a judge yes`, async () => {
    const articles = {
      a1: { v: atCosine(1), title: 'alpha [e1]' },
      a2: { v: atCosine(1), title: 'alpha two [e1]' },
      strong: { v: atCosine(0.9), title: 'strong one [e9]' },
      sameEvent: { v: atCosine(0.75, 2), title: 'judged [e1]' },
      otherEvent: { v: atCosine(0.75, 3), title: 'judged [e7]' },
      far: { v: atCosine(0.6, 2) },
    }
    const judged = await run({ Event: ['a1', 'a2'] }, articles, { judge: judge() })
    expect(sets(judged.clusters)).toContainEqual(['a1', 'a2', 'sameEvent', 'strong'])
    expect(judged.stats).toMatchObject({ attachStrong: 1, attachJudgeConfirmed: 1, attachJudgeRejected: 1 })
    // The fallback path never attaches below ATTACH_WITHOUT_JUDGE
    const fallback = await run({ Event: ['a1', 'a2'] }, articles)
    expect(sets(fallback.clusters)).toContainEqual(['a1', 'a2', 'strong'])
    expect(fallback.stats.attachFallbackSkipped).toBe(2)
  })

  it(`grows a cluster through attach by at most ${ATTACH_MAX_GROWTH}x its size, best cosine first`, async () => {
    const articles: Record<string, A> = { a1: { v: atCosine(1) }, a2: { v: atCosine(1) } }
    ;[0.99, 0.97, 0.95, 0.93, 0.91].forEach((c, i) => (articles[`s${i}`] = { v: atCosine(c), outlet: 'same' }))
    const { clusters, stats } = await run({ Event: ['a1', 'a2'] }, articles)
    expect(sets(clusters)[0]).toEqual(['a1', 'a2', 's0', 's1'])
    expect(stats.attachCapped).toBe(3)
  })

  it('seeds a new cluster when two outlets agree by the fallback rule', async () => {
    const { clusters, stats } = await run(
      {},
      {
        x1: { v: atCosine(1, 2), outlet: 'ap' },
        x2: { v: atCosine(0.95, 2), outlet: 'reuters' },
        y1: { v: atCosine(0.1, 3), outlet: 'ap' },
        y2: { v: atCosine(0.1, 3), outlet: 'ap' },
      }
    )
    expect(sets(clusters)).toEqual([['x1', 'x2']])
    expect(stats.seeded).toBe(1)
  })

  it('leaves articles without a stored vector where TF-IDF put them', async () => {
    const { clusters, stats } = await run(
      { 'TF-IDF only': ['x1', 'x2'], Event: ['a1'] },
      { x1: { v: null }, x2: { v: null }, a1: { v: atCosine(1) }, loose: { v: null } }
    )
    expect(sets(clusters)).toEqual([['x1', 'x2'], ['a1']])
    expect(stats.withoutVectors).toBe(1)
  })
})

describe('titles', () => {
  it('titles a merged cluster with the member headline nearest the centroid', async () => {
    const { clusters } = await run(
      { 'Old title': ['a1'], B: ['b1', 'b2'] },
      {
        a1: { v: atCosine(1), title: 'Edge headline' },
        b1: { v: atCosine(0.96), title: 'Central headline' },
        b2: { v: atCosine(0.94), title: 'Other headline' },
      }
    )
    expect(clusters[0].clusterTitle).toBe('Central headline')
  })

  it('skips On This Day, WATCH, live and question headlines when another qualifies', () => {
    const v: Record<string, Float32Array> = { w: atCosine(1), q: atCosine(1), o: atCosine(1), l: atCosine(1), n: atCosine(0.9) }
    const t: Record<string, string> = {
      w: 'WATCH: Earthquake hits Los Angeles',
      q: 'What did the quake break?',
      o: 'On This Day: the 1994 quake',
      l: 'Live: aftershocks continue',
      n: 'Magnitude 5 earthquake rattles Los Angeles',
    }
    expect(pickClusterTitle(Object.keys(t), (id) => v[id], (id) => t[id], 'x')).toBe(t.n)
    expect(pickClusterTitle(['w', 'q'], (id) => v[id], (id) => t[id], 'x')).toBe(t.w)
  })
})

describe('tokens and vectors', () => {
  it('folds case and possessives and drops stopwords, keeping headline order', () => {
    expect([...headlineTokens("Spain's far-right Vox wins the vote")].sort()).toEqual(['far', 'right', 'spain', 'vote', 'vox'])
    expect(headlineTokenList('Jensen Huang faces Congress')).toEqual(['jensen', 'huang', 'faces', 'congress'])
  })
  it('parses pgvector text and rejects malformed input', () => {
    expect(Array.from(parseVectorText('[0.5,-1,2e-1]')!)).toEqual([0.5, -1, Math.fround(0.2)])
    expect(parseVectorText('[0.5,1]', 3)).toBeNull()
    expect(parseVectorText('[]')).toBeNull()
    expect(parseVectorText('[1,,2]')).toBeNull()
  })
})
