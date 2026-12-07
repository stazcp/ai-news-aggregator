// temporary — remove before the PR
// READ-ONLY dump of 48 h replay windows for replay3.ts. Every query runs in a READ ONLY
// transaction. The URL is never printed. Usage: tsx dump-windows.ts [--coverage] <end-ISO>...
import { writeFileSync, mkdirSync } from 'fs'
import { resolve } from 'path'
import { neon } from '@neondatabase/serverless'

const url = process.env.DATABASE_URL
if (!url) throw new Error('DATABASE_URL is not set')
const sql = neon(url)
// Snapshots go to <REPLAY_DIR>/data (default <repo>/.replay-story-quality/data), where replay3.ts reads them.
const OUT = resolve(process.env.REPLAY_DIR || '.replay-story-quality', 'data')
mkdirSync(OUT, { recursive: true })

async function ro<T = any>(q: any): Promise<T[]> {
  const [rows] = await sql.transaction([q], { readOnly: true })
  return rows as T[]
}

async function main() {
  const args = process.argv.slice(2)
  if (args[0] === '--coverage') {
    const cov = await ro(sql`
      SELECT date_trunc('hour', a.published_at) - make_interval(hours => extract(hour from a.published_at)::int % 12) AS half_day,
             count(*)::int AS n, count(c.article_id)::int AS with_vec,
             count(*) FILTER (WHERE a.body_format IS NULL)::int AS no_fmt
      FROM articles a LEFT JOIN article_chunks c ON c.article_id = a.id AND c.chunk_index = 0 AND c.embedding IS NOT NULL
      WHERE a.published_at > now() - interval '9 days' GROUP BY 1 ORDER BY 1`)
    const [now] = await ro(sql`SELECT now() AS now, max(published_at) AS newest FROM articles`)
    console.log(JSON.stringify(now))
    for (const r of cov) console.log(new Date(r.half_day).toISOString(), r.n, r.with_vec, r.no_fmt)
    return
  }
  for (const end of args) {
    const t0 = Date.now()
    const articles = await ro(sql`
      SELECT id, title, left(body, 2000) AS body, body_format, url, category, published_at, source,
             jsonb_build_object('urlToImage', raw_json->'urlToImage', 'source', raw_json->'source', 'sourceType', raw_json->'sourceType', 'videoId', raw_json->'videoId') AS raw_json
      FROM articles
      WHERE published_at > ${end}::timestamptz - interval '48 hours' AND published_at <= ${end}::timestamptz
      ORDER BY published_at DESC, id`)
    const vecs = await ro(sql`
      SELECT c.article_id, c.embedding::text AS embedding
      FROM article_chunks c JOIN articles a ON a.id = c.article_id
      WHERE a.published_at > ${end}::timestamptz - interval '48 hours' AND a.published_at <= ${end}::timestamptz
        AND c.chunk_index = 0 AND c.embedding IS NOT NULL`)
    const tag = end.replace(/[:.]/g, '')
    writeFileSync(`${OUT}/articles-${tag}.json`, JSON.stringify(articles))
    writeFileSync(`${OUT}/vectors-${tag}.json`, JSON.stringify(vecs))
    console.log(end, 'articles', articles.length, 'vectors', vecs.length, ((Date.now() - t0) / 1000).toFixed(1) + 's')
  }
}
main().catch((e) => { console.error('dump failed:', String(e?.message || e).slice(0, 300)); process.exit(1) })
