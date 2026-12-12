import {
  DEFAULT_JUDGE_MAX_CALLS,
  JUDGE_CACHE_PREFIX,
  JUDGE_CACHE_TTL_SECONDS,
  JUDGE_PAIRS_PER_CALL,
  MergeJudge,
  buildJudgePrompt,
  judgePairKey,
  parseJudgeReply,
  type JudgePair,
  type VerdictCache,
} from '../mergeJudge'

const h = (title: string) => ({ title, outlet: 'ap', date: '2026-11-29' })
const pair = (n: number): JudgePair => ({ a: [h(`Story ${n} A`)], b: [h(`Story ${n} B`)] })
/** A reply saying yes to the pairs listed, for a batch of n. */
const reply = (n: number, yes: number[]) =>
  JSON.stringify({ answers: Array.from({ length: n }, (_, i) => ({ pair: i + 1, same: yes.includes(i + 1) })) })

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

describe('parseJudgeReply', () => {
  it('reads one verdict per pair', () => {
    expect(parseJudgeReply(reply(3, [1, 3]), 3)).toEqual({
      same: [true, false, true],
      answered: [true, true, true],
    })
  })
  it('treats a missing, malformed or duplicate answer as no, and leaves it unanswered', () => {
    const text = JSON.stringify({
      answers: [{ pair: 1, same: true }, { pair: 1, same: false }, { pair: 2, same: 'yes' }, { pair: 9, same: true }],
    })
    expect(parseJudgeReply(text, 3)).toEqual({ same: [true, false, false], answered: [true, false, false] })
    expect(parseJudgeReply('not json', 2)).toEqual({ same: [false, false], answered: [false, false] })
    expect(parseJudgeReply(null, 1).same).toEqual([false])
  })
})

describe('prompt and cache key', () => {
  it('lists every pair with headline, outlet and date', () => {
    const text = buildJudgePrompt([pair(1), pair(2)])
    expect(text).toContain('Pair 2\nA:\n  - "Story 2 A" (ap, 2026-11-29)')
    expect(text).toContain('"answers"')
  })
  it('treats different reports or reactions from one hearing or release as the same event', () => {
    const text = buildJudgePrompt([pair(1)])
    expect(text).toMatch(
      /Different reports, quotes, takeaways or reactions from the same hearing, testimony, document release or joint announcement are the SAME event/
    )
    // Different events on one topic stay separate
    expect(text).toContain('the same topic, person, company or country but a different event')
  })
  it('keys verdicts under a prefix bumped with the prompt', () => {
    expect(JUDGE_CACHE_PREFIX).toBe('merge-judge:v2:')
    expect(judgePairKey(pair(1)).startsWith(JUDGE_CACHE_PREFIX)).toBe(true)
  })
  it('keys a pair by its judged headlines, whatever the order', () => {
    const p = { a: [h('x'), h('y')], b: [h('z')] }
    expect(judgePairKey(p)).toBe(judgePairKey({ a: [h('z')], b: [h('y'), h('x')] }))
    expect(judgePairKey(p)).not.toBe(judgePairKey({ a: [h('x')], b: [h('z')] }))
  })
})

describe('MergeJudge', () => {
  it(`batches ${JUDGE_PAIRS_PER_CALL} pairs per call and returns verdicts in order`, async () => {
    const call = jest.fn(async (_s: string, user: string) => {
      const n = (user.match(/^Pair \d+$/gm) ?? []).length
      return reply(n, [1])
    })
    const judge = new MergeJudge({ call })
    const verdicts = await judge.decide(Array.from({ length: 25 }, (_, i) => pair(i)))
    expect(call).toHaveBeenCalledTimes(2)
    expect(verdicts[0]).toBe(true)
    expect(verdicts[1]).toBe(false)
    expect(verdicts[20]).toBe(true)
    expect(judge.stats).toMatchObject({ calls: 2, confirmed: 2, rejected: 23, fallback: 0 })
  })

  it('allows 14 calls per run by default', async () => {
    expect(DEFAULT_JUDGE_MAX_CALLS).toBe(14)
    const call = jest.fn(async (_s: string, user: string) => reply((user.match(/^Pair \d+$/gm) ?? []).length, []))
    const judge = new MergeJudge({ call })
    await judge.decide(Array.from({ length: JUDGE_PAIRS_PER_CALL * 20 }, (_, i) => pair(i)))
    expect(call).toHaveBeenCalledTimes(14)
  })
  it('stops at the call ceiling and leaves the rest to the fallback rule', async () => {
    const call = jest.fn(async () => reply(JUDGE_PAIRS_PER_CALL, []))
    const judge = new MergeJudge({ call, maxCalls: 1 })
    const verdicts = await judge.decide(Array.from({ length: 30 }, (_, i) => pair(i)))
    expect(call).toHaveBeenCalledTimes(1)
    expect(verdicts.slice(0, 20).every((v) => v === false)).toBe(true)
    expect(verdicts.slice(20).every((v) => v === undefined)).toBe(true)
    expect(judge.stats.fallback).toBe(10)
  })

  it('answers cached pairs without a call and caches new answered verdicts for 72h', async () => {
    const cache = memoryCache()
    cache.store.set(judgePairKey(pair(1)), 'yes')
    const call = jest.fn(async () => reply(1, [1]))
    const judge = new MergeJudge({ call, cache })
    expect(await judge.decide([pair(1)])).toEqual([true])
    expect(call).not.toHaveBeenCalled()
    expect(await judge.decide([pair(2)])).toEqual([true])
    expect(cache.store.get(judgePairKey(pair(2)))).toBe('yes')
    expect(cache.ttls).toEqual([JUDGE_CACHE_TTL_SECONDS])
    expect(judge.stats).toMatchObject({ calls: 1, cached: 1 })
  })

  it('leaves a pair the reply left unanswered to the fallback rule, uncached and not rejected', async () => {
    const cache = memoryCache()
    const judge = new MergeJudge({ call: async () => JSON.stringify({ answers: [] }), cache })
    expect(await judge.decide([pair(1)])).toEqual([undefined])
    expect(cache.store.size).toBe(0)
    expect(judge.stats).toMatchObject({ unanswered: 1, rejected: 0, confirmed: 0 })
  })

  it('treats a null, garbled or truncated reply as unanswered, not as a rejection', async () => {
    for (const text of [null, '{"answers":[{"pair":1,"same":tr', 'not json']) {
      const judge = new MergeJudge({ call: async () => text })
      expect(await judge.decide([pair(1), pair(2)])).toEqual([undefined, undefined])
      expect(judge.stats).toMatchObject({ unanswered: 2, rejected: 0 })
    }
    // A partial reply decides only the pairs it answered
    const judge = new MergeJudge({ call: async () => JSON.stringify({ answers: [{ pair: 2, same: false }] }) })
    expect(await judge.decide([pair(1), pair(2)])).toEqual([undefined, false])
    expect(judge.stats).toMatchObject({ unanswered: 1, rejected: 1 })
  })

  it('stops calling for the run after a transport failure (timeout, 5xx, connection)', async () => {
    for (const error of [new Error('Request timed out.'), Object.assign(new Error('bad gateway'), { status: 502 })]) {
      const call = jest.fn(async () => {
        throw error
      })
      const judge = new MergeJudge({ call })
      const verdicts = await judge.decide(Array.from({ length: 45 }, (_, i) => pair(i)))
      expect(call).toHaveBeenCalledTimes(1)
      expect(verdicts.every((v) => v === undefined)).toBe(true)
      expect(judge.stats).toMatchObject({ failures: 1, fallback: 45, stopped: 'transport' })
    }
  })

  it('falls back on a failed call and stops calling after an auth or rate-limit error', async () => {
    const call = jest.fn(async () => {
      throw Object.assign(new Error('rate limited'), { status: 429 })
    })
    const judge = new MergeJudge({ call })
    const verdicts = await judge.decide(Array.from({ length: 45 }, (_, i) => pair(i)))
    expect(call).toHaveBeenCalledTimes(1)
    expect(verdicts.every((v) => v === undefined)).toBe(true)
    expect(judge.stats).toMatchObject({ failures: 1, fallback: 45, stopped: 'rate limit' })
  })

  it('without a key, decides nothing and makes no call', async () => {
    const judge = new MergeJudge({ call: null })
    expect(await judge.decide([pair(1)])).toEqual([undefined])
  })
})
