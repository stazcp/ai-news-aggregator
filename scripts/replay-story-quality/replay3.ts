// temporary — remove before the PR
// Offline replay of one window with the worktree's clustering, REAL Groq judge/classify calls
// (budgeted, key never printed) and file-backed verdict caches. No database access at all.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs'
import { resolve } from 'path'
import { createHash } from 'crypto'

// Output dir: REPLAY_DIR, else <repo>/.replay-story-quality (snapshots in <dir>/data).
const SQ = resolve(process.env.REPLAY_DIR || '.replay-story-quality')
mkdirSync(SQ, { recursive: true })
const BUDGET = 60
// Snapshots written by dump-windows.ts (read-only). The old 11-25/11-27/11-30 windows lost their
// stored vectors to the 7-day article_chunks prune; these windows all post-date the 11-30 fixture.
const D = `${SQ}/data`
const snap = (tag: string, anchor: string) => ({ art: `${D}/articles-${tag}.json`, vec: `${D}/vectors-${tag}.json`, anchor })
const windows: Record<string, { art: string; vec: string; anchor: string }> = {
  w0: snap('2026-12-05T050000Z', '2026-12-05T05:00:00.000Z'),
  w1: snap('2026-12-04T000000Z', '2026-12-04T00:00:00.000Z'),
  w2: snap('2026-12-03T000000Z', '2026-12-03T00:00:00.000Z'),
}
const win = process.argv[2]
const W = windows[win]
const OFFLINE = process.env.OFFLINE === '1' // no Groq calls: cache hits only, the rest to fallback

// Key: read from process.env only, never printed
if (!OFFLINE && !process.env.GROQ_API_KEY) throw new Error('GROQ_API_KEY is not set')
if (!W) throw new Error(`unknown window ${win}`)

async function main() {
  const { toClusterArticle } = await import('../../src/lib/evidence/clusterInput')
  const { outletFromSource } = await import('../../src/lib/clustering/sourceDiversity')
  const { deterministicClusters } = await import('../../src/lib/clustering/deterministicClusters')
  const { parseVectorText } = await import('../../src/lib/clustering/embeddingMerge')
  const { MergeJudge, DEFAULT_JUDGE_MAX_CALLS, JUDGE_MAX_CALLS_ENV } = await import('../../src/lib/clustering/mergeJudge')
  const { classifyStories } = await import('../../src/lib/clustering/storyClassifier')
  const { selectShownStories } = await import('../../src/lib/homepage/storyRanking')
  const { storyCategory } = await import('../../src/lib/evidence/clusterPersist')
  const { fastJsonBatchCall } = await import('../../src/lib/ai/groq')

  const budgetFile = `${SQ}/groq-budget.json`
  const budget = existsSync(budgetFile) ? JSON.parse(readFileSync(budgetFile, 'utf8')) : { used: 0 }
  let runCalls = 0
  let refused: string | null = null
  const call = OFFLINE ? null : async (system: string, user: string, tokens: number) => {
    if (refused) throw Object.assign(new Error('refused earlier'), { status: 401 })
    if (budget.used >= BUDGET) throw new Error('replay Groq budget exhausted')
    budget.used++; runCalls++
    writeFileSync(budgetFile, JSON.stringify(budget))
    await new Promise((r) => setTimeout(r, 2500))
    try {
      return await fastJsonBatchCall('replay', system, user, tokens)
    } catch (e: any) {
      if (e?.status === 401 || e?.status === 403) refused = `Groq returned HTTP ${e.status}`
      throw e
    }
  }
  const failIfRefused = () => {
    if (!refused) return
    console.error(`${win}: stopped — ${refused} (key rejected or network blocked); ${budget.used}/${BUDGET} calls used`)
    process.exit(2)
  }
  const jcFile = `${SQ}/judge-cache.json`
  const jc: Record<string, string> = existsSync(jcFile) ? JSON.parse(readFileSync(jcFile, 'utf8')) : {}
  const judge = new MergeJudge({
    call,
    cache: { get: async (k) => jc[k] ?? null, set: async (k, v) => { jc[k] = v; writeFileSync(jcFile, JSON.stringify(jc)) } },
    maxCalls: Number(process.env[JUDGE_MAX_CALLS_ENV] || DEFAULT_JUDGE_MAX_CALLS),
  })

  let rows = (JSON.parse(readFileSync(W.art, 'utf8')) as any[]).map((r) => ({ ...r, body: String(r.body ?? '').slice(0, 2000) }))
  rows.sort((a, b) => Date.parse(b.published_at) - Date.parse(a.published_at) || (a.id < b.id ? -1 : 1))
  rows = rows.slice(0, 8000)
  const vec = new Map<string, Float32Array>()
  for (const v of JSON.parse(readFileSync(W.vec, 'utf8')) as any[]) { const p = parseVectorText(v.embedding, 384); if (p) vec.set(v.article_id, p) }
  const art = new Map<string, any>(rows.map((r) => [r.id, r]))
  const articles = rows.map(toClusterArticle)
  const outletById = new Map(rows.map((r) => [r.id, outletFromSource(r.source)]))
  const A = Date.parse(W.anchor)
  const t = Date.now()
  const res = await deterministicClusters(articles, outletById, vec, { judge })
  const ms = Date.now() - t
  failIfRefused()
  const byId = new Map(articles.map((a) => [a.id, a]))

  const inputs = res.clusters.map((c, i) => {
    const ids = [...new Set(c.articleIds)]
    return {
      id: `c${i}`, title: c.clusterTitle, category: storyCategory(ids.map((id) => byId.get(id))), kind: null as string | null, memberIds: ids,
      members: ids.map((a) => ({ id: a, source: art.get(a).source, title: art.get(a).title, publishedAt: Date.parse(art.get(a).published_at) })),
    }
  })
  // classify: the first ranking's top 90 (3 calls x 30), as the ingest's ceiling allows
  const first = selectShownStories(inputs, A, 90)
  const ccFile = `${SQ}/classify-cache.json`
  const cc: Record<string, any> = existsSync(ccFile) ? JSON.parse(readFileSync(ccFile, 'utf8')) : {}
  const headlinesOf = (s: any) => [...new Set([...s.members].sort((a: any, b: any) => b.publishedAt - a.publishedAt).map((m: any) => m.title.trim()))].slice(0, 4) as string[]
  const keyOf = (h: string[]) => createHash('sha256').update(h.join('\n')).digest('hex')
  const toClassify = first.map((s) => ({ id: s.id, headlines: headlinesOf(s) })).filter((s) => !cc[keyOf(s.headlines)])
  const cl = await classifyStories(toClassify, { call, maxCalls: 3 })
  failIfRefused()
  for (const s of toClassify) { const r = cl.results.get(s.id); if (r) cc[keyOf(s.headlines)] = r }
  writeFileSync(ccFile, JSON.stringify(cc))
  let classifiedCount = 0
  for (const s of inputs) { const r = cc[keyOf(headlinesOf(s))]; if (r) { s.kind = r.kind; if (r.category) s.category = r.category; classifiedCount++ } }
  const shown = selectShownStories(inputs, A, 60)

  const ageH = (ms: number) => ((A - ms) / 3.6e6).toFixed(1)
  const out: string[] = []
  const p = (x: string) => out.push(x)
  p(`${win} anchor ${W.anchor}: ${rows.length} articles; titled ${res.titled} -> ${res.clusters.length}; ${ms}ms; stats ${JSON.stringify(res.stats)}`)
  p(`judge ${JSON.stringify(judge.stats)}; classify ${JSON.stringify(cl.stats)} (classified in window: ${classifiedCount}); groq calls this run ${runCalls}, budget used ${budget.used}/${BUDGET}`)
  p('\n== merges')
  const side = (ids: string[]) => `[${ids.length}] ${[...new Set(ids.map((id) => art.get(id).title))].slice(0, 3).map((x: string) => x.slice(0, 60)).join(' / ')}`
  for (const e of res.log) if (e.kind === 'merge') p(`MERGE ${e.reason} ${e.cosine}${e.evidence ? ' ev=' + e.evidence.join('|') : ''} :: ${side(e.ids[0])} ++ ${side(e.ids[1])}`)
  p('\n== top 60')
  shown.forEach((r, i) => p(`#${i + 1} ${r.rankScore.toFixed(3)} out=${r.outletCount} n=${r.memberIds.length} newest=${ageH(r.newestAt)}h kind=${r.kind ?? '-'}${r.roundup ? ' DOWN' : ''}${r.sports ? ' SPORT' : ''} [${r.category}] | ${r.title.slice(0, 90)}`))
  p('\n== top 30 headlines')
  shown.slice(0, 30).forEach((r, i) => {
    const hs = [...new Map([...r.members].sort((a, b) => b.publishedAt - a.publishedAt).map((m) => [m.title.trim().toLowerCase(), `${ageH(m.publishedAt)}h ${m.source}: ${m.title.slice(0, 90)}`])).values()]
    p(`-- #${i + 1} ${r.title.slice(0, 80)} (${r.memberIds.length})`)
    hs.slice(0, Number(process.env.HL || 14)).forEach((h) => p('   ' + h))
    if (hs.length > Number(process.env.HL || 14)) p(`   ... +${hs.length - Number(process.env.HL || 14)}`)
  })
  // duplicate candidates in top 30
  const cen = (ids: string[]) => { const s = new Float64Array(384); let any = false; for (const id of ids) { const v = vec.get(id); if (v) { any = true; for (let k = 0; k < 384; k++) s[k] += v[k] } } if (!any) return null; const n = Math.hypot(...s); return s.map((x) => x / n) }
  const cs = shown.slice(0, 30).map((r) => cen(r.memberIds))
  p('\n== top-30 pairs cos>=0.6')
  for (let i = 0; i < cs.length; i++) for (let j = i + 1; j < cs.length; j++) { if (!cs[i] || !cs[j]) continue; let d = 0; for (let k = 0; k < 384; k++) d += cs[i]![k] * cs[j]![k]; if (d >= 0.6) p(`  #${i + 1} ~ #${j + 1} ${d.toFixed(3)} | ${shown[i].title.slice(0, 55)} || ${shown[j].title.slice(0, 55)}`) }
  const nv = shown.filter((s) => /nvidia|huang/i.test(s.title) || s.members.filter((m) => /nvidia|huang/i.test(m.title)).length >= s.members.length / 2)
  p(`\nnvidia/huang cards in top 60: ${nv.length} at ${nv.map((s) => '#' + (shown.indexOf(s) + 1) + '(n' + s.memberIds.length + ')').join(' ')}`)
  p(`top-20 sports: ${shown.slice(0, 20).filter((s) => s.sports).length}; top-20 downranked (shopping/newscast): ${shown.slice(0, 20).filter((s) => s.roundup).length}`)
  const la = shown.findIndex((s) => /los angeles|southern california/i.test(s.title) && /quake/i.test(s.title)), ak = shown.findIndex((s) => /alaska/i.test(s.title))
  p(`LA quake #${la + 1}, Alaska #${ak + 1}`)
  writeFileSync(`${SQ}/r3-${win}.txt`, out.join('\n'))

  // ---- compact result block (stdout + result-<window>.md) ----
  const { headlineTokens, GEOGRAPHY_TOKENS } = await import('../../src/lib/clustering/embeddingMerge')
  const df = new Map<string, number>()
  for (const r of rows) for (const tk of headlineTokens(r.title)) df.set(tk, (df.get(tk) || 0) + 1)
  const maxDf = Math.max(10, 0.02 * rows.length)
  const entities = (s: any) => {
    const keys = new Set<string>(); const n = new Map<string, number>()
    for (const m of s.members) { const k = m.title.trim().toLowerCase(); if (keys.has(k)) continue; keys.add(k); for (const tk of headlineTokens(m.title)) n.set(tk, (n.get(tk) || 0) + 1) }
    const need = Math.max(1, Math.ceil(keys.size / 3))
    return new Set([...n].filter(([tk, c]) => c >= need && (df.get(tk) ?? 1) <= maxDf && !GEOGRAPHY_TOKENS.has(tk)).map(([tk]) => tk))
  }
  const short = (x: string) => x.replace(/\s+/g, ' ').slice(0, 70)
  const titleOf = (id: string) => short(art.get(id)?.title ?? id)
  const B: string[] = []
  B.push(`## ${win} — window ending ${W.anchor} (${rows.length} articles)`)
  B.push(`- judge: ${judge.stats.calls} calls, ${judge.stats.cached} cached, ${judge.stats.confirmed} confirmed / ${judge.stats.rejected} rejected, ${judge.stats.fallback} to fallback${judge.stats.stopped ? ` (stopped: ${judge.stats.stopped})` : ''}`)
  B.push(`- merges: ${res.stats.merges} (${res.stats.auto} auto, ${res.stats.judgeConfirmed} judged yes, ${res.stats.fallbackAccepted} fallback); attach: ${res.stats.attached} (${res.stats.attachStrong} strong, ${res.stats.attachJudgeConfirmed} judged yes, ${res.stats.attachJudgeRejected} no, ${res.stats.attachFallbackSkipped} undecided, ${res.stats.attachCapped} capped)`)
  B.push(`- classify: ${cl.stats.calls} calls, ${cl.stats.classified} classified, ${cl.stats.skipped} left; Groq calls this window ${runCalls}, total ${budget.used}/${BUDGET}`)
  const confirmedPairs = res.log.filter((e: any) => e.reason === 'judge')
  B.push(`- confirmed by the judge (${confirmedPairs.length}; mark wrong ones):`)
  for (const e of confirmedPairs) B.push(`  - [ ] ${e.kind} ${e.cosine}: "${titleOf(e.ids[0][0])}" ++ "${e.kind === 'attach' ? short(e.title) : titleOf(e.ids[1][0])}"`)
  B.push('- top 10:')
  shown.slice(0, 10).forEach((r, i) => B.push(`  ${i + 1}. ${short(r.title)} — ${r.outletCount} outlets, newest ${ageH(r.newestAt)}h`))
  const ents = shown.slice(0, 30).map(entities)
  const dups: string[] = []
  for (let j = 1; j < ents.length; j++) for (let i = 0; i < j; i++) { const sh = [...ents[j]].filter((tk) => ents[i].has(tk)); if (sh.length) { dups.push(`  - #${j + 1} "${short(shown[j].title)}" shares [${sh.join(', ')}] with #${i + 1} "${short(shown[i].title)}"`); break } }
  B.push(`- top-30 cards sharing an entity with a higher card (possible duplicates): ${dups.length}`)
  B.push(...dups)
  B.push(`- top 20: ${shown.slice(0, 20).filter((s) => s.sports).length} sports, ${shown.slice(0, 20).filter((s) => s.roundup).length} shopping/newscast`)
  const largest = [...res.clusters].sort((a, b) => b.articleIds.length - a.articleIds.length)[0]
  B.push(`- largest cluster: ${largest.articleIds.length} articles — "${short(largest.clusterTitle)}"`)
  const block = B.join('\n')
  writeFileSync(`${SQ}/result-${win}.md`, block + '\n')
  console.log(block)
}
main().catch((e) => { console.error('replay failed:', String(e?.message || e).slice(0, 300)); process.exit(1) })
