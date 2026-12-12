import type { NeonQueryFunction } from '@neondatabase/serverless'
import {
  fetchCandidateRows,
  fetchHomepageAnchor,
  selectFromCandidates,
  type CandidateRow,
  type HomepageClusterRow,
} from '@/lib/homepage/storySelection'
import {
  decideTopGroups,
  foldsFromGroups,
  TOP_DEDUPE_CARDS,
  TOP_DEDUPE_HEADLINES_PER_CARD,
  type DedupeCard,
  type TopDedupeDecision,
  type TopFold,
} from '@/lib/clustering/topDedupe'
import type { JsonBatchCall, VerdictCache } from '@/lib/clustering/mergeJudge'
import { foldWholeStories } from './clusterPersist'

type Sql = NeonQueryFunction<false, false>

export interface TopDedupeResult {
  decision: TopDedupeDecision
  /** The cards sent (or that would be sent), in page order. */
  cards: DedupeCard[]
  folds: TopFold[]
  /** Losers the selection hides once folded (simulated on the same rows). */
  hidden: string[]
  /** Losers the selection would still show: a fold that does not hide its loser is not applied. */
  stillShown: string[]
  /** Member rows added to winners (0 in a dry run). */
  membersAdded: number
  dryRun: boolean
}

/** The card the model sees for a selected story: title plus a few other member headlines. */
export function toDedupeCard(row: HomepageClusterRow): DedupeCard {
  const title = row.title.trim()
  const headlines = (row.headlines ?? [])
    .filter((h) => h.trim() && h.trim() !== title)
    .slice(0, TOP_DEDUPE_HEADLINES_PER_CARD)
  return { id: row.id, title, headlines }
}

/**
 * Applies `folds` to the candidate rows in memory (every loser member added
 * to its winner, as foldWholeStories does) and reruns the homepage
 * selection: which losers it then hides and which it would still show.
 */
export function simulateFolds(
  rows: CandidateRow[],
  anchorMs: number,
  folds: TopFold[]
): { hidden: string[]; stillShown: string[] } {
  const byId = new Map(rows.map((r) => [r.id, r]))
  const extra = new Map<string, NonNullable<CandidateRow['members']>>()
  for (const { winnerId, loserIds } of folds) {
    for (const loserId of loserIds) {
      const list = extra.get(winnerId) ?? []
      list.push(...(byId.get(loserId)?.members ?? []))
      extra.set(winnerId, list)
    }
  }
  const folded = rows.map((r) => {
    const add = extra.get(r.id)
    if (!add) return r
    const members = [...(r.members ?? [])]
    const have = new Set(members.map((m) => m.id))
    for (const m of add) {
      if (!have.has(m.id)) {
        have.add(m.id)
        members.push(m)
      }
    }
    return { ...r, members }
  })
  const shown = new Set(selectFromCandidates(folded, anchorMs).map((r) => r.id))
  const losers = folds.flatMap((f) => f.loserIds)
  return {
    hidden: losers.filter((id) => !shown.has(id)),
    stillShown: losers.filter((id) => shown.has(id)),
  }
}

/**
 * The same-event dedupe of the homepage's top cards (topDedupe): one model
 * call (or a cached verdict) over the first TOP_DEDUPE_CARDS of the shared
 * selection, then each group's lower-ranked cards fold into its highest-
 * ranked one through foldWholeStories (additive, no deletes). Only folds the
 * selection verifiably hides are applied. In a dry run nothing is written:
 * the caller passes a read-only `sql` and no cache writes happen.
 */
export async function dedupeHomepageTop(
  sql: Sql,
  opts: {
    call?: JsonBatchCall | null
    cache?: VerdictCache | null
    maxCalls?: number
    dryRun?: boolean
  }
): Promise<TopDedupeResult> {
  const dryRun = !!opts.dryRun
  const empty = (decision: TopDedupeDecision): TopDedupeResult => ({
    decision,
    cards: [],
    folds: [],
    hidden: [],
    stillShown: [],
    membersAdded: 0,
    dryRun,
  })
  const anchor = await fetchHomepageAnchor(sql)
  if (!anchor) return empty({ groups: [], source: 'none', calls: 0, reason: 'no stories' })
  const anchorMs = new Date(anchor).getTime()
  const rows = await fetchCandidateRows(sql, anchor)
  const top = selectFromCandidates(rows, anchorMs).slice(0, TOP_DEDUPE_CARDS)
  const cards = top.map(toDedupeCard)
  const decision = await decideTopGroups(cards, {
    call: opts.call,
    cache: dryRun ? null : opts.cache,
    maxCalls: opts.maxCalls,
  })
  const folds = foldsFromGroups(
    decision.groups,
    top.map((r) => r.id)
  )
  const { hidden, stillShown } = simulateFolds(rows, anchorMs, folds)
  const result: TopDedupeResult = { ...empty(decision), cards, folds, hidden, stillShown }
  if (dryRun || hidden.length === 0) return result
  const hide = new Set(hidden)
  const pairs = folds.flatMap(({ winnerId, loserIds }) =>
    loserIds.filter((id) => hide.has(id)).map((loserId) => ({ winnerId, loserId }))
  )
  const added = await foldWholeStories(sql, pairs)
  for (const { winnerId, loserId } of pairs) {
    console.log(`top-fold ${loserId} -> ${winnerId}`)
  }
  const byWinner = new Map<string, string[]>()
  for (const { winnerId, articleId } of added) {
    byWinner.set(winnerId, [...(byWinner.get(winnerId) ?? []), articleId])
  }
  for (const [winnerId, ids] of byWinner) {
    // Undo: delete exactly these (cluster_id, article_id) rows
    console.log(`top-fold added to ${winnerId}: ${ids.sort().join(',')}`)
  }
  result.membersAdded = added.length
  return result
}

/** The one-line run summary. */
export function topDedupeSummary(r: TopDedupeResult): string {
  const d = r.decision
  const head =
    d.source === 'none'
      ? `skipped (${d.reason ?? 'nothing decided'})`
      : `${d.source === 'cache' ? 'cached verdict' : `${d.calls} call`}, ${d.groups.length} groups`
  const folded = r.dryRun
    ? `${r.hidden.length} cards would fold`
    : `${r.hidden.length} cards folded (+${r.membersAdded} members)`
  const kept = r.stillShown.length ? `, ${r.stillShown.length} not folded (still shown)` : ''
  return `Top dedupe${r.dryRun ? ' [dry run]' : ''}: ${head}; ${folded}${kept}.`
}
