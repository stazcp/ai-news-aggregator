import { readFileSync } from 'fs'
import { join } from 'path'
import { fastJsonBatchCall } from '@/lib/ai/groq'
import { decideTopGroups, type DedupeCard } from '@/lib/clustering/topDedupe'

// Runs the production top-dedupe prompt and parser on the replay fixtures
// (src/lib/clustering/__tests__/fixtures/top-dedupe): one Groq call per
// window, no cache, no database. Prints the raw reply and the groups.

const DIR = join(__dirname, '../src/lib/clustering/__tests__/fixtures/top-dedupe')

async function main() {
  const windows = process.argv.slice(2).length ? process.argv.slice(2) : ['w0', 'w1', 'w2']
  for (const w of windows) {
    const cards = JSON.parse(readFileSync(join(DIR, `${w}.json`), 'utf8')) as DedupeCard[]
    let raw: string | null = null
    const decision = await decideTopGroups(cards, {
      call: async (system, user, tokens) => (raw = await fastJsonBatchCall(`topDedupeFixture-${w}`, system, user, tokens)),
      cache: null,
      maxCalls: 1,
    })
    const pos = new Map(cards.map((c, i) => [c.id, i + 1]))
    const title = new Map(cards.map((c) => [c.id, c.title]))
    console.log(`== ${w}: ${decision.source}${decision.reason ? ` (${decision.reason})` : ''}, calls ${decision.calls}`)
    console.log(`raw reply: ${raw}`)
    for (const g of decision.groups) {
      console.log(`  group: ${g.map((id) => `#${pos.get(id)} "${title.get(id)}"`).join('  |  ')}`)
    }
    if (!decision.groups.length) console.log('  (no groups)')
  }
}

main().catch((err) => {
  console.error('✖ top dedupe fixture run failed:', (err as Error)?.message ?? String(err))
  process.exit(1)
})
