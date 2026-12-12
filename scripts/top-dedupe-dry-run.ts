import './load-env'
import type { NeonQueryFunction } from '@neondatabase/serverless'
import { fastJsonBatchCall } from '@/lib/ai/groq'
import { getSql } from '@/lib/evidence/db'
import { dedupeHomepageTop, topDedupeSummary } from '@/lib/evidence/topDedupe'

// Dry run of the top-card same-event dedupe against the live DB: every query
// runs in its own READ ONLY transaction (a write would be refused by
// Postgres), the verdict cache is neither read nor written, and exactly one
// model call is made. Prints the top cards, the model's groups and which
// cards would fold. Writes nothing.

type Sql = NeonQueryFunction<false, false>

function readOnly(base: Sql): Sql {
  const wrapped = (strings: TemplateStringsArray, ...values: unknown[]) =>
    base
      .transaction([base(strings, ...values)], { readOnly: true })
      .then((results) => results[0])
  return wrapped as unknown as Sql
}

async function main() {
  const sql = readOnly(getSql())
  const r = await dedupeHomepageTop(sql, {
    call: (system, user, tokens) => fastJsonBatchCall('topDedupeDryRun', system, user, tokens),
    cache: null,
    maxCalls: 1,
    dryRun: true,
  })
  const title = new Map(r.cards.map((c) => [c.id, c.title]))
  const pos = new Map(r.cards.map((c, i) => [c.id, i + 1]))
  console.log(`top ${r.cards.length} cards:`)
  r.cards.forEach((c, i) => console.log(`  ${i + 1}. [${c.id}] ${c.title}`))
  console.log(`model groups (${r.decision.source}${r.decision.reason ? `: ${r.decision.reason}` : ''}):`)
  for (const g of r.decision.groups) {
    console.log(`  - ${g.map((id) => `#${pos.get(id)} "${title.get(id)}"`).join('  |  ')}`)
  }
  const hidden = new Set(r.hidden)
  for (const f of r.folds) {
    for (const l of f.loserIds) {
      console.log(
        `would fold #${pos.get(l)} "${title.get(l)}" -> #${pos.get(f.winnerId)} "${title.get(f.winnerId)}"` +
          ` (${hidden.has(l) ? 'hidden after fold' : 'STILL SHOWN after fold: not applied'})`
      )
    }
  }
  console.log(topDedupeSummary(r))
}

main().catch((err) => {
  console.error('✖ top dedupe dry run failed:', (err as Error)?.message ?? String(err))
  process.exit(1)
})
