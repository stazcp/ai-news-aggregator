import { contentHash, persistArticles, resetBodyFormatColumnCheck } from '../persist'
import { Article } from '@/types'

// No DB: getSql returns a recorder that captures each query and replies from
// a queue, so nothing is ever written anywhere.
const queries: { text: string; values: unknown[] }[] = []
const replies: unknown[][] = []
jest.mock('../db', () => ({
  getSql: () =>
    async (strings: TemplateStringsArray, ...values: unknown[]) => {
      queries.push({ text: strings.join('$?'), values })
      return replies.shift() ?? []
    },
}))
const embedTexts = jest.fn(async (texts: string[]) => texts.map(() => [0.1, 0.2]))
jest.mock('../embeddings', () => ({ embedTexts: (texts: string[]) => embedTexts(texts) }))

afterEach(() => {
  resetBodyFormatColumnCheck()
  queries.length = 0
  replies.length = 0
  embedTexts.mockClear()
})

function article(n: number, fields: Partial<Article> = {}): Article {
  return {
    id: `a${n}`,
    title: `Title ${n}`,
    description: `Lead ${n}.`,
    content: `<p>Lead ${n}. More text with &amp; entity.</p><img src="https://example.com/${n}.jpg">`,
    url: `https://example.com/${n}`,
    urlToImage: `https://example.com/${n}.jpg`,
    imageWidth: 640,
    publishedAt: '2026-11-29T10:00:00Z',
    source: { name: 'Example', url: 'https://example.com' },
    category: 'Business',
    ...fields,
  }
}

describe('persistArticles', () => {
  it('stores clean bodies and trimmed raw_json, and reports the body bytes inserted', async () => {
    const a1 = article(1)
    const a2 = article(2)
    replies.push([]) // no existing hashes
    replies.push([]) // body_format column not there yet (migration 008 unapplied)
    // RETURNING rows, keyed by the real content hashes (sha256 of the url)
    replies.push([
      { id: 'ev-1', content_hash: contentHash(a1), body_bytes: 30, in_window: true },
      { id: 'ev-2', content_hash: contentHash(a2), body_bytes: 12, in_window: true },
    ])
    const result = await persistArticles([a1, a2])

    expect(result.inserted).toBe(2)
    expect(result.bodyBytes).toBe(42)
    const insert = queries[2]
    expect(insert.text).toMatch(/INSERT INTO articles/)
    const bodies = insert.values.find(
      (v) => Array.isArray(v) && (v as string[]).some((s) => String(s).includes('More text'))
    ) as string[]
    expect(bodies).toEqual(['Lead 1. More text with & entity.', 'Lead 2. More text with & entity.'])
    const raw = insert.values.find(
      (v) => Array.isArray(v) && (v as string[]).some((s) => String(s).includes('urlToImage'))
    ) as string[]
    expect(JSON.parse(raw[0])).toEqual({
      urlToImage: 'https://example.com/1.jpg',
      imageWidth: 640,
      source: { name: 'Example', url: 'https://example.com' },
    })
    // Chunks are built from the same clean body
    expect(embedTexts).toHaveBeenCalledTimes(1)
    expect(embedTexts.mock.calls[0][0]).toEqual([
      'Title 1 Lead 1. More text with & entity.',
      'Title 2 Lead 2. More text with & entity.',
    ])
  })

  it('does not embed an inserted article outside the chunk retention window', async () => {
    const fresh = article(1)
    const old = article(2, { publishedAt: '2026-01-01T00:00:00Z' })
    replies.push([])
    replies.push([])
    replies.push([
      { id: 'ev-1', content_hash: contentHash(fresh), body_bytes: 30, in_window: true },
      { id: 'ev-2', content_hash: contentHash(old), body_bytes: 30, in_window: false },
    ])
    const result = await persistArticles([fresh, old])
    expect(result.inserted).toBe(2)
    expect(result.chunksEmbedded).toBe(1)
    expect(embedTexts.mock.calls[0][0]).toEqual(['Title 1 Lead 1. More text with & entity.'])
    // The window check is the same max(published_at)-anchored cutoff as prune
    expect(queries[2].text).toMatch(
      /published_at >= LEAST\(\(SELECT max\(published_at\) FROM articles\), now\(\)\)\s*- make_interval\(days => \$\?::int\)/
    )
    expect(queries[2].values).toContain(7)
  })

  it('reports zero body bytes when everything was already stored', async () => {
    const a = article(1)
    replies.push([{ content_hash: contentHash(a) }])
    const result = await persistArticles([a])
    expect(result).toEqual({ fetched: 1, inserted: 0, chunksEmbedded: 0, skippedExisting: 1, bodyBytes: 0 })
    expect(queries).toHaveLength(1)
  })

  it('sends SQL NULL for raw_json when nothing is left to keep', async () => {
    const a = article(1, { urlToImage: '', imageWidth: undefined, source: { name: '', url: '' } })
    replies.push([])
    replies.push([])
    replies.push([{ id: 'ev-1', content_hash: contentHash(a), body_bytes: 1, in_window: true }])
    await persistArticles([a])
    const arrays = queries[2].values.filter(Array.isArray) as unknown[][]
    // source, url, title, category, published_at, body, raw_json, hash
    expect(arrays[6]).toEqual([null])
  })

  it('stamps body_format = 1 once migration 008 added the column, and leaves it out before', async () => {
    const a = article(1)
    replies.push([], [{ present: 1 }], [{ id: 'ev-1', content_hash: contentHash(a), body_bytes: 1, in_window: true }])
    await persistArticles([a])
    expect(queries[1].text).toMatch(/information_schema\.columns/)
    expect(queries[2].text).toMatch(/content_hash, body_format\)/)
    expect(queries[2].values).toContain(1)

    // A second run in the same process reuses the check
    queries.length = 0
    const b = article(2)
    replies.push([], [{ id: 'ev-2', content_hash: contentHash(b), body_bytes: 1, in_window: true }])
    await persistArticles([b])
    expect(queries.some((q) => /information_schema/.test(q.text))).toBe(false)
    expect(queries[1].text).toMatch(/body_format/)

    resetBodyFormatColumnCheck()
    queries.length = 0
    replies.push([], [], [{ id: 'ev-3', content_hash: contentHash(a), body_bytes: 1, in_window: true }])
    await persistArticles([a])
    expect(queries[2].text).not.toMatch(/body_format/)
  })
})
