import type { VerdictCache } from '../mergeJudge'
import {
  TOP_DEDUPE_CACHE_PREFIX,
  TOP_DEDUPE_CACHE_TTL_SECONDS,
  TOP_DEDUPE_MAX_GROUP,
  buildTopDedupePrompt,
  decideTopGroups,
  foldsFromGroups,
  parseTopDedupeReply,
  topDedupeKey,
  type DedupeCard,
} from '../topDedupe'

const card = (id: string, title = `Title ${id}`, headlines: string[] = []): DedupeCard => ({
  id,
  title,
  headlines,
})
const cards = ['s1', 's2', 's3', 's4', 's5'].map((id) => card(id))

function memoryCache(): VerdictCache & { store: Map<string, string>; ttls: number[] } {
  const store = new Map<string, string>()
  const ttls: number[] = []
  return {
    store,
    ttls,
    get: async (k) => store.get(k) ?? null,
    set: async (k, v, ttl) => {
      store.set(k, v)
      ttls.push(ttl)
    },
  }
}

beforeEach(() => jest.spyOn(console, 'warn').mockImplementation(() => {}))
afterEach(() => jest.restoreAllMocks())

describe('parseTopDedupeReply', () => {
  it('reads groups as 0-based indices', () => {
    expect(parseTopDedupeReply('{"groups":[[1,4],[2,3,5]]}', 5)).toEqual([
      [0, 3],
      [1, 2, 4],
    ])
  })

  it('accepts an empty answer', () => {
    expect(parseTopDedupeReply('{"groups":[]}', 5)).toEqual([])
  })

  it.each([
    ['null', null],
    ['not JSON', 'groups: 1,2'],
    ['no groups key', '{"answers":[]}'],
    ['groups not an array', '{"groups":{"a":[1,2]}}'],
    ['a single-card group', '{"groups":[[1]]}'],
    ['an id out of range', '{"groups":[[1,6]]}'],
    ['id 0', '{"groups":[[0,1]]}'],
    ['a non-integer id', '{"groups":[[1,2.5]]}'],
    ['a string id', '{"groups":[["1","2"]]}'],
    ['a repeated id within a group', '{"groups":[[2,2]]}'],
    ['a card in two groups', '{"groups":[[1,2],[2,3]]}'],
    ['an oversized group', `{"groups":[[${Array.from({ length: TOP_DEDUPE_MAX_GROUP + 1 }, (_, i) => i + 1)}]]}`],
  ])('rejects the whole reply on %s', (_name, text) => {
    expect(parseTopDedupeReply(text, 5)).toBeNull()
  })

  it('one bad group voids the good ones too', () => {
    expect(parseTopDedupeReply('{"groups":[[1,2],[3,9]]}', 5)).toBeNull()
  })
})

describe('foldsFromGroups', () => {
  const order = ['a', 'b', 'c', 'd', 'e']

  it('folds lower-ranked cards into the highest-ranked one of each group', () => {
    expect(foldsFromGroups([['d', 'b'], ['e', 'c', 'a']], order)).toEqual([
      { winnerId: 'a', loserIds: ['c', 'e'] },
      { winnerId: 'b', loserIds: ['d'] },
    ])
  })

  it('ignores ids not on the page and drops groups left with one card', () => {
    expect(foldsFromGroups([['a', 'zz'], ['c', 'd', 'yy']], order)).toEqual([
      { winnerId: 'c', loserIds: ['d'] },
    ])
  })
})

describe('buildTopDedupePrompt', () => {
  it('numbers cards in page order with at most three headlines each', () => {
    const p = buildTopDedupePrompt([
      card('x', 'Huang to face senators', ['h1', 'h2', 'h3', 'h4']),
      card('y', 'Say "hi"'),
    ])
    expect(p).toContain('1. "Huang to face senators"\n   - "h1"\n   - "h2"\n   - "h3"\n2.')
    expect(p).not.toContain('h4')
    expect(p).toContain(`2. "Say 'hi'"`)
  })
})

describe('decideTopGroups', () => {
  it('makes one call, maps numbers to ids and caches the verdict by card set', async () => {
    const cache = memoryCache()
    const call = jest.fn().mockResolvedValue('{"groups":[[2,4]]}')
    const d = await decideTopGroups(cards, { call, cache, maxCalls: 1 })
    expect(d).toEqual({ groups: [['s2', 's4']], source: 'model', calls: 1 })
    expect(call).toHaveBeenCalledTimes(1)
    const key = topDedupeKey(cards.map((c) => c.id))
    expect(key.startsWith(TOP_DEDUPE_CACHE_PREFIX)).toBe(true)
    expect(JSON.parse(cache.store.get(key)!)).toEqual({ groups: [['s2', 's4']] })
    expect(cache.ttls).toEqual([TOP_DEDUPE_CACHE_TTL_SECONDS])
  })

  it('a rerun over the same cards, in any order, reuses the verdict without a call', async () => {
    const cache = memoryCache()
    await decideTopGroups(cards, { call: async () => '{"groups":[[1,3]]}', cache, maxCalls: 1 })
    const call = jest.fn()
    const d = await decideTopGroups([...cards].reverse(), { call, cache, maxCalls: 1 })
    expect(call).not.toHaveBeenCalled()
    expect(d).toEqual({ groups: [['s1', 's3']], source: 'cache', calls: 0 })
  })

  it('caches an empty verdict too', async () => {
    const cache = memoryCache()
    await decideTopGroups(cards, { call: async () => '{"groups":[]}', cache, maxCalls: 1 })
    const call = jest.fn()
    expect((await decideTopGroups(cards, { call, cache, maxCalls: 1 })).source).toBe('cache')
    expect(call).not.toHaveBeenCalled()
  })

  it('decides nothing and caches nothing on a malformed reply', async () => {
    const cache = memoryCache()
    const d = await decideTopGroups(cards, { call: async () => '{"groups":[[1,99]]}', cache, maxCalls: 1 })
    expect(d).toMatchObject({ groups: [], source: 'none', calls: 1, reason: 'malformed reply' })
    expect(cache.store.size).toBe(0)
  })

  it('decides nothing on a transport error and flags it', async () => {
    const err = Object.assign(new Error('Request timed out.'), { name: 'APIConnectionTimeoutError' })
    const d = await decideTopGroups(cards, {
      call: async () => {
        throw err
      },
      cache: memoryCache(),
      maxCalls: 1,
    })
    expect(d).toMatchObject({ groups: [], source: 'none', calls: 1, reason: 'call failed' })
  })

  it('makes no call when disabled, without an LLM, or with under two cards', async () => {
    const call = jest.fn()
    expect((await decideTopGroups(cards, { call, maxCalls: 0 })).reason).toBe('disabled')
    expect((await decideTopGroups(cards, { call: null, maxCalls: 1 })).reason).toBe('no LLM')
    expect((await decideTopGroups(cards.slice(0, 1), { call, maxCalls: 1 })).reason).toBe(
      'fewer than 2 cards'
    )
    expect(call).not.toHaveBeenCalled()
  })

  it('ignores a cached verdict naming a card no longer on the page', async () => {
    const cache = memoryCache()
    cache.store.set(topDedupeKey(cards.map((c) => c.id)), JSON.stringify({ groups: [['s1', 'gone']] }))
    const call = jest.fn().mockResolvedValue('{"groups":[]}')
    const d = await decideTopGroups(cards, { call, cache, maxCalls: 1 })
    expect(call).toHaveBeenCalledTimes(1)
    expect(d.source).toBe('model')
  })
})
