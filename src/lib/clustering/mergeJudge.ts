import { createHash } from 'crypto'
import {
  describeGroqError,
  isGroqAuthError,
  isGroqRateLimitError,
  isGroqTransportFailure,
} from '@/lib/ai/groqErrors'

/**
 * LLM confirmation of embedding-proposed merges. The embedding merge proposes
 * cluster pairs; one batched call to the fast model asks, per pair, whether
 * the two clusters report the same specific news event or a directly
 * continuing story. Pure apart from the injected call and cache, so tests
 * mock both.
 *
 * Cost bounds: JUDGE_PAIRS_PER_CALL pairs per call, at most
 * maxCalls (DEFAULT_JUDGE_MAX_CALLS, env JUDGE_MAX_CALLS_ENV) calls per run,
 * and every verdict cached for JUDGE_CACHE_TTL_SECONDS under a hash of the
 * two clusters' judged headlines (the same pairs recur every run). A pair
 * the judge could not decide (no key, ceiling reached, call failed, or a
 * reply that left it unanswered) comes back undefined, and the caller
 * applies its deterministic fallback rule.
 */

export const JUDGE_PAIRS_PER_CALL = 20
export const DEFAULT_JUDGE_MAX_CALLS = 14
export const JUDGE_MAX_CALLS_ENV = 'MERGE_JUDGE_MAX_CALLS'
/** Headlines shown per cluster: the ones nearest its centroid. */
export const JUDGE_HEADLINES_PER_CLUSTER = 4
export const JUDGE_CACHE_TTL_SECONDS = 72 * 3600
/** Bumped with the prompt, so verdicts from an older prompt are not reused. */
export const JUDGE_CACHE_PREFIX = 'merge-judge:v2:'
/** Answer budget per call (the model's reasoning headroom is added on top). */
const JUDGE_ANSWER_TOKENS = 700

export interface JudgeHeadline {
  title: string
  outlet: string
  /** YYYY-MM-DD */
  date: string
}

export interface JudgePair {
  a: JudgeHeadline[]
  b: JudgeHeadline[]
}

/** Durable verdict store (production: summary_cache via pgStore; replays: memory). */
export interface VerdictCache {
  get(key: string): Promise<string | null>
  set(key: string, value: string, ttlSeconds: number): Promise<void>
}

export type JsonBatchCall = (system: string, user: string, answerTokens: number) => Promise<string | null>

export interface JudgeStats {
  /** Pairs sent to decide(). */
  pairs: number
  calls: number
  cached: number
  confirmed: number
  rejected: number
  /** Pairs left undecided (no key, ceiling, failure): the fallback rule decides. */
  fallback: number
  /** Pairs a reply did not answer (null, garbled or truncated): the fallback rule decides. */
  unanswered: number
  failures: number
  /** Set when the judge stopped calling for the rest of the run (auth / rate limit / transport). */
  stopped?: string
}

/** Cache key: a hash of both clusters' sorted judged headlines, order-independent. */
export function judgePairKey(pair: JudgePair): string {
  const side = (hs: JudgeHeadline[]) => hs.map((h) => h.title.trim()).sort()
  const sides = [JSON.stringify(side(pair.a)), JSON.stringify(side(pair.b))].sort()
  return JUDGE_CACHE_PREFIX + createHash('sha256').update(sides.join('\n')).digest('hex')
}

const JUDGE_SYSTEM =
  'You are a news desk editor deciding whether two groups of headlines cover the same story. ' +
  'Reply with JSON only.'

export function buildJudgePrompt(pairs: JudgePair[]): string {
  const line = (h: JudgeHeadline) => `  - "${h.title.replace(/"/g, "'")}" (${h.outlet}, ${h.date})`
  const body = pairs
    .map((p, i) => `Pair ${i + 1}\nA:\n${p.a.map(line).join('\n')}\nB:\n${p.b.map(line).join('\n')}`)
    .join('\n\n')
  return `For each pair, decide whether group A and group B report the SAME specific news event, or B directly continues A's story (its aftermath, reaction or next step).
Answer true only for the same incident, announcement, vote, trial, hearing, deal, game or release.
Different reports, quotes, takeaways or reactions from the same hearing, testimony, document release or joint announcement are the SAME event: answer true.
Answer false for: the same topic, person, company or country but a different event; different games or matches; a roundup, listicle, preview or weekly summary versus one specific event; shopping deals.
Return exactly {"answers":[{"pair":1,"same":true},{"pair":2,"same":false}]} with one entry per pair.

${body}`
}

/**
 * The verdict for each of `n` pairs. `answered` marks the pairs the reply
 * actually decided; `same` is meaningful only for those (an unanswered pair
 * reads `false` here, and the judge hands it to the fallback rule instead).
 */
export function parseJudgeReply(
  text: string | null | undefined,
  n: number
): { same: boolean[]; answered: boolean[] } {
  const same = new Array<boolean>(n).fill(false)
  const answered = new Array<boolean>(n).fill(false)
  if (!text) return { same, answered }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { same, answered }
  }
  const answers = (parsed as { answers?: unknown })?.answers
  if (!Array.isArray(answers)) return { same, answered }
  for (const entry of answers) {
    const pair = (entry as { pair?: unknown })?.pair
    const value = (entry as { same?: unknown })?.same
    if (typeof pair !== 'number' || !Number.isInteger(pair) || pair < 1 || pair > n) continue
    if (typeof value !== 'boolean' || answered[pair - 1]) continue
    same[pair - 1] = value
    answered[pair - 1] = true
  }
  return { same, answered }
}

export class MergeJudge {
  readonly stats: JudgeStats = {
    pairs: 0,
    calls: 0,
    cached: 0,
    confirmed: 0,
    rejected: 0,
    fallback: 0,
    unanswered: 0,
    failures: 0,
  }
  private readonly call: JsonBatchCall | null
  private readonly cache: VerdictCache | null
  private readonly maxCalls: number

  constructor(opts: { call?: JsonBatchCall | null; cache?: VerdictCache | null; maxCalls?: number }) {
    this.call = opts.call ?? null
    this.cache = opts.cache ?? null
    this.maxCalls = Math.max(0, opts.maxCalls ?? DEFAULT_JUDGE_MAX_CALLS)
  }

  /** Verdicts in input order: true / false, or undefined when the fallback rule must decide. */
  async decide(pairs: JudgePair[]): Promise<(boolean | undefined)[]> {
    this.stats.pairs += pairs.length
    const out = new Array<boolean | undefined>(pairs.length).fill(undefined)
    const keys = pairs.map(judgePairKey)
    const pending: number[] = []
    for (let i = 0; i < pairs.length; i++) {
      const hit = await this.cacheGet(keys[i])
      if (hit === 'yes' || hit === 'no') {
        out[i] = hit === 'yes'
        this.stats.cached++
        this.count(out[i]!)
      } else {
        pending.push(i)
      }
    }
    for (let start = 0; start < pending.length; start += JUDGE_PAIRS_PER_CALL) {
      const batch = pending.slice(start, start + JUDGE_PAIRS_PER_CALL)
      if (!this.call || this.stats.stopped || this.stats.calls >= this.maxCalls) {
        this.stats.fallback += batch.length
        continue
      }
      this.stats.calls++
      let reply: string | null
      try {
        reply = await this.call(
          JUDGE_SYSTEM,
          buildJudgePrompt(batch.map((i) => pairs[i])),
          JUDGE_ANSWER_TOKENS
        )
      } catch (error) {
        this.stats.failures++
        this.stats.fallback += batch.length
        if (isGroqAuthError(error)) this.stats.stopped = 'auth'
        else if (isGroqRateLimitError(error)) this.stats.stopped = 'rate limit'
        // A timeout / 5xx / connection error: a hanging Groq would cost the
        // SDK timeout on every remaining batch, so stop for the run.
        else if (isGroqTransportFailure(error)) this.stats.stopped = 'transport'
        console.warn('⚠️ merge judge call failed; fallback rule decides:', describeGroqError(error))
        continue
      }
      const { same, answered } = parseJudgeReply(reply, batch.length)
      for (let k = 0; k < batch.length; k++) {
        const i = batch[k]
        if (!answered[k]) {
          // Not a rejection: leave it undefined so the fallback rule decides
          this.stats.unanswered++
          continue
        }
        out[i] = same[k]
        this.count(same[k])
        await this.cacheSet(keys[i], same[k] ? 'yes' : 'no')
      }
    }
    return out
  }

  private count(same: boolean) {
    if (same) this.stats.confirmed++
    else this.stats.rejected++
  }

  private async cacheGet(key: string): Promise<string | null> {
    if (!this.cache) return null
    try {
      return await this.cache.get(key)
    } catch {
      return null
    }
  }

  private async cacheSet(key: string, value: string): Promise<void> {
    if (!this.cache) return
    try {
      await this.cache.set(key, value, JUDGE_CACHE_TTL_SECONDS)
    } catch {
      // A lost cache write only costs a repeat call next run
    }
  }
}
