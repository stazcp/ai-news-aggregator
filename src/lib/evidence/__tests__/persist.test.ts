import {
  articleBody,
  articleSourceSlug,
  chunkText,
  contentHash,
  isSlimRawJson,
  sanitizeArticleText,
  slimRawJson,
  slimRawJsonParam,
  stripUnstorable,
  toDate,
} from '../persist'
import { Article } from '@/types'
import { sourceSlug } from '../sourceSlug'

function makeArticle(url: string): Article {
  return {
    id: 'a1',
    title: 'Test Article',
    description: 'A description',
    url,
    urlToImage: '',
    publishedAt: new Date('2026-01-01').toISOString(),
    source: { name: 'Test', url: 'https://example.com' },
    category: 'World News',
  }
}

describe('contentHash', () => {
  it('is stable for the same URL and ignores surrounding whitespace', () => {
    expect(contentHash(makeArticle('https://example.com/a'))).toBe(
      contentHash(makeArticle('  https://example.com/a '))
    )
  })

  it('differs for different URLs', () => {
    expect(contentHash(makeArticle('https://example.com/a'))).not.toBe(
      contentHash(makeArticle('https://example.com/b'))
    )
  })
})

describe('articleBody', () => {
  it.each(['…', '...'])('drops a description that is the content truncated with "%s"', (ellipsis) => {
    const article = makeArticle('https://example.com/a')
    article.content = 'The full video description goes on and on for a while.'
    article.description = `The full video description goes on${ellipsis}`
    expect(articleBody(article)).toBe(article.content)
  })

  it('keeps the full text over a truncated copy of equal length', () => {
    const article = makeArticle('https://example.com/a')
    article.content = 'Same text'
    article.description = 'Same text…'
    expect(articleBody(article)).toBe('Same text')
  })

  it('keeps a truncated description whose text appears mid-content, not as its prefix', () => {
    const article = makeArticle('https://example.com/a')
    article.content = 'Intro sentence. The full video description goes on and on.'
    article.description = 'The full video description…'
    expect(articleBody(article)).toBe(`${article.description}\n${article.content}`)
  })

  it('drops an RSS teaser that appears verbatim inside the content markup, storing clean text', () => {
    const article = makeArticle('https://example.com/a')
    article.description = 'Lead text...'
    article.content = '<p>Lead text...</p>'
    expect(articleBody(article)).toBe('Lead text...')
  })

  it('keeps only the full description for a video (300-char cut + full text)', () => {
    const full = 'word '.repeat(400).trim()
    const cut = full.slice(0, 300)
    const article = makeArticle('https://www.youtube.com/watch?v=dQw4w9WgXcQ')
    article.description = `${cut.slice(0, cut.lastIndexOf(' ')).trimEnd()}…`
    article.content = full
    expect(articleBody(article)).toBe(full)
  })

  it('keeps a short "AI…" description when the content only mentions AI mid-text', () => {
    const article = makeArticle('https://example.com/a')
    article.description = 'AI…'
    article.content = 'Regulators discussed how AI models are trained.'
    expect(articleBody(article)).toBe(`AI…\n${article.content}`)
  })

  it('keeps both when a truncated description is not a lead of the content', () => {
    const article = makeArticle('https://example.com/a')
    article.content = 'Completely different body text.'
    article.description = 'Some other teaser…'
    expect(articleBody(article)).toBe('Some other teaser…\nCompletely different body text.')
  })

  it('keeps the full content when the description is its lead paragraph', () => {
    const article = makeArticle('https://example.com/a')
    article.description = 'short desc'
    article.content = 'short desc plus much longer full article text'
    expect(articleBody(article)).toBe('short desc plus much longer full article text')
  })

  it('keeps both parts when neither contains the other', () => {
    const article = makeArticle('https://example.com/a')
    article.description = 'summary text'
    article.content = 'different full text'
    expect(articleBody(article)).toBe('summary text\ndifferent full text')
  })

  it('collapses identical description and content', () => {
    const article = makeArticle('https://example.com/a')
    article.description = 'same text'
    article.content = 'same text'
    expect(articleBody(article)).toBe('same text')
  })

  it('falls back to the title when there is no body text', () => {
    const article = makeArticle('https://example.com/a')
    article.description = undefined
    expect(articleBody(article)).toBe('Test Article')
  })
})

describe('chunkText', () => {
  it('returns empty for blank input', () => {
    expect(chunkText('   ')).toEqual([])
  })

  it('returns a single chunk for short text and normalizes whitespace', () => {
    expect(chunkText('hello\n\n  world')).toEqual(['hello world'])
  })

  it('splits long text into overlapping chunks capped at 2 per article', () => {
    // Non-repeating fixture: every 150-char window is unique, so an overlap
    // regression at ANY offset fails the absolute-position assertions below
    // (a periodic fixture let step-size bugs pass silently).
    const text = Array.from({ length: 3000 }, (_, i) =>
      String.fromCharCode(0x30a0 + (i % 90), 0x61 + (Math.floor(i / 90) % 26))
    )
      .join('')
      .slice(0, 3000)
    const chunks = chunkText(text)
    expect(chunks.length).toBe(2)
    expect(chunks.every((c) => c.length <= 1200)).toBe(true)
    // Chunk 0 covers [0, 1200); chunk 1 starts at 1200 - 150 = 1050.
    expect(chunks[0]).toBe(text.slice(0, 1200))
    expect(chunks[1]).toBe(text.slice(1050, 2250))
    expect(chunks[1].slice(0, 150)).toBe(chunks[0].slice(-150))
  })

  it('caps very long text at 2 chunks (storage diet)', () => {
    expect(chunkText('x'.repeat(50_000)).length).toBe(2)
  })

  // A lone surrogate JSON-encodes to an invalid escape, and the Neon HTTP
  // driver sends params as JSON — so one emoji on a chunk boundary failed the
  // INSERT, and because backfill re-selects zero-chunk articles forever, the
  // same row killed every scheduled run for three days (article ev-48138).
  const hasLoneSurrogate = (s: string) =>
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s)

  it('never splits a surrogate pair across a chunk boundary', () => {
    // Place 🚀 (U+1F680) so its two code units straddle offset 1200 exactly.
    const text = 'a'.repeat(1199) + '🚀' + 'b'.repeat(2000)
    const chunks = chunkText(text)

    expect(chunks.length).toBeGreaterThan(1)
    for (const c of chunks) expect(hasLoneSurrogate(c)).toBe(false)
  })

  it('produces chunks whose JSON encoding carries no surrogate escape', () => {
    // Asserting round-trip is VACUOUS: an escaped lone surrogate is valid JSON
    // and parses back fine — it is Postgres and Neon that reject it, not
    // JSON.parse. The real predicate is that no \ud800-\udfff escape is
    // emitted at all, which is exactly what the wire carries.
    const text = 'a'.repeat(1199) + '🚀' + 'b'.repeat(2000)
    const encoded = JSON.stringify(chunkText(text))

    expect(encoded).not.toMatch(/\\u[dD][89abAB][0-9a-fA-F]{2}/)
    // Guard the guard: a deliberately broken chunk WOULD trip this assertion.
    expect(JSON.stringify(['a\uD83D'])).toMatch(/\\u[dD][89abAB][0-9a-fA-F]{2}/)
  })

  it('never starts a chunk on an orphaned low surrogate', () => {
    // Covers the start++ trim, which no test exercised: deleting that line from
    // sliceWholeCodePoints left the whole suite green. Chunk 1 begins at
    // 1200-150 = 1050, so the LOW half must sit exactly there — meaning the
    // high half is at 1049. (Padding to 1050 puts the HIGH half on the
    // boundary, which start++ correctly ignores, and the mutation survives.)
    const text = 'a'.repeat(1049) + '🚀' + 'b'.repeat(2000)
    const chunks = chunkText(text)

    expect(chunks.length).toBeGreaterThan(1)
    for (const c of chunks) expect(hasLoneSurrogate(c)).toBe(false)
    // The low half must not lead chunk 1.
    expect(chunks[1].charCodeAt(0)).toBeLessThan(0xdc00)
  })

  it('drops surrogates the feed itself delivered unpaired', () => {
    // Not from our slicing — some feeds emit a half-character directly.
    const chunks = chunkText('before \uD83D after')
    expect(chunks).toEqual(['before after'])
  })

  it('keeps whole emoji that do not land on a boundary', () => {
    expect(chunkText('launch 🚀 today')).toEqual(['launch 🚀 today'])
  })
})

describe('stripUnstorable', () => {
  // persistArticles sends title and body as bare text params BEFORE chunkText
  // ever runs, so a lone surrogate arriving from a feed kills the INSERT one
  // step earlier than the bug this PR started from. rss-parser decodes numeric
  // character references without validating pairing, and `&#55357;&#56898;` is
  // how WordPress-family feeds emit an emoji — half of one is enough.
  it('removes an unpaired high surrogate', () => {
    expect(stripUnstorable('Rocket \uD83D launch')).toBe('Rocket  launch')
  })

  it('removes an unpaired low surrogate', () => {
    expect(stripUnstorable('Rocket \uDE80 launch')).toBe('Rocket  launch')
  })

  it('preserves valid pairs', () => {
    expect(stripUnstorable('Rocket 🚀 launch')).toBe('Rocket 🚀 launch')
    expect(stripUnstorable('🚀🎉👍')).toBe('🚀🎉👍')
  })

  it('leaves ordinary text untouched', () => {
    expect(stripUnstorable('plain ascii, ünïcödé, 日本語')).toBe('plain ascii, ünïcödé, 日本語')
  })

  it('produces output that survives JSON encoding', () => {
    const dirty = 'Rocket \uD83D launch'
    expect(JSON.stringify(dirty)).toContain('\\ud83d')
    expect(JSON.stringify(stripUnstorable(dirty))).not.toContain('\\ud83d')
  })

  it('makes raw_json survive the ::jsonb cast, not just the Neon wire', () => {
    // Two distinct rejections. JSON.stringify escapes a lone surrogate to the
    // ASCII text \ud83d, so the param passes Neon's HTTP body parser and is
    // then rejected by Postgres with "invalid input syntax for type json"
    // (PG 8.14.1: json tolerates such escapes, jsonb does not). Verified
    // against the live database — the earlier assumption that raw_json was
    // inherently safe was wrong.
    const dirty = makeArticle('https://example.com/a')
    dirty.source = { name: 'Rocket \uD83D News', url: 'https://example.com' }

    const before = JSON.stringify(slimRawJson(dirty))
    expect(before).toContain('\\ud83d') // would reach Postgres and be rejected

    const after = JSON.stringify(slimRawJson(sanitizeArticleText(dirty)))
    expect(after).not.toContain('\\ud83d')
    expect(JSON.parse(after).source.name).toBe('Rocket  News')
  })

  it('sanitizes every field raw_json carries, not just the title', () => {
    const a = makeArticle('https://example.com/a')
    a.title = `t\uD83D`
    a.urlToImage = `i\uD83D`
    a.category = `c\uD83D`
    a.source = { name: `n\uD83D`, url: `s\uD83D` }
    a.description = `d\uD83D`
    a.content = `b\uD83D`

    const clean = sanitizeArticleText(a)
    const serialized = JSON.stringify(slimRawJson(clean))

    expect(serialized).not.toContain('\\ud83d')
    expect([clean.title, clean.urlToImage, clean.category, clean.description, clean.content]).toEqual(
      ['t', 'i', 'c', 'd', 'b']
    )
    expect(clean.source).toEqual({ name: 'n', url: 's' })
  })

  it('leaves a fully-populated clean article structurally identical', () => {
    // makeArticle sets only 8 of Article's 14 fields, and toEqual ignores
    // undefined — so asserting on it alone proved little about the rest.
    const a: Article = {
      ...makeArticle('https://example.com/a'),
      content: 'body text',
      imageWidth: 640,
      imageHeight: 480,
      summary: 'a summary',
      sourceType: 'video',
      videoId: 'abc123',
      urlToImage: 'https://example.com/i.png',
    }
    expect(sanitizeArticleText(a)).toEqual(a)
    // Nothing silently coerced: every string field is byte-identical.
    expect(sanitizeArticleText(a).source).toEqual(a.source)
    expect(sanitizeArticleText(a).videoId).toBe('abc123')
    expect(sanitizeArticleText(a).sourceType).toBe('video')
  })

  it('covers every SLIM_RAW_KEYS field, including publishedAt and id', () => {
    // publishedAt is the easy one to miss: the published_at COLUMN goes through
    // toDate(), but slimRawJson stores the field verbatim off the feed's
    // <pubDate>, so it reaches raw_json — and the ::jsonb cast — unvalidated.
    const a = makeArticle('https://example.com/a')
    a.id = `id\uD83D`
    a.publishedAt = `2026-01-01T00:00:00.000Z\uD83D`
    a.url = `https://example.com/a\uD83D`

    const clean = sanitizeArticleText(a)
    expect(clean.id).toBe('id')
    expect(clean.publishedAt).toBe('2026-01-01T00:00:00.000Z')
    expect(clean.url).toBe('https://example.com/a')
    expect(JSON.stringify(slimRawJson(clean))).not.toContain('\\ud83d')
  })

  it('strips NUL, which Postgres also cannot store', () => {
    // Same shape as the surrogates and the same untrusted source: "\u0000" is
    // legal JSON, so JSON.parse of an LLM response yields a real NUL. Postgres
    // rejects it in text ("invalid byte sequence for encoding UTF8: 0x00") and
    // at a jsonb cast ("unsupported Unicode escape sequence").
    expect(stripUnstorable('a\u0000b')).toBe('ab')
    expect(JSON.stringify(stripUnstorable('a\u0000b'))).not.toContain('\\u0000')
  })

  it('degrades instead of throwing on absent or non-string input', () => {
    // It runs on every article before the `if (a.url)` guard, so a field the
    // feed omitted must not abort the batch.
    expect(stripUnstorable(undefined)).toBe('')
    expect(stripUnstorable(null)).toBe('')
    expect(() => stripUnstorable(12345 as unknown as string)).not.toThrow()
  })
})

describe('slimRawJson', () => {
  const full = {
    ...makeArticle('https://example.com/a'),
    content: 'full article text',
    summary: 'an old cached summary',
    imageWidth: 640,
    imageHeight: 480,
  }

  it('keeps only what no column holds: image fields and the source object', () => {
    const slim = JSON.parse(JSON.stringify(slimRawJson({ ...full, urlToImage: 'https://example.com/i.jpg' })))
    expect(slim).toEqual({
      urlToImage: 'https://example.com/i.jpg',
      imageWidth: 640,
      imageHeight: 480,
      source: { name: 'Test', url: 'https://example.com' },
    })
    // Columns already hold these; body text lives in articles.body
    for (const k of ['id', 'title', 'url', 'publishedAt', 'category', 'description', 'content', 'summary']) {
      expect(slim).not.toHaveProperty(k)
    }
  })

  it('omits empty values and returns null when nothing is left', () => {
    const bare = { ...makeArticle('https://example.com/a'), source: { name: '', url: '' } }
    expect(slimRawJson(bare)).toBeNull()
    expect(slimRawJsonParam(bare)).toBeNull()
    expect(JSON.parse(slimRawJsonParam(full) as string)).not.toHaveProperty('urlToImage')
  })

  it('trims a legacy stored raw_json (old slim or full feed shape) to the new contract', () => {
    const legacy = {
      id: 'x', title: 't', url: 'u', publishedAt: 'p', category: 'c',
      urlToImage: 'https://example.com/i.jpg', imageWidth: 10,
      source: { name: 'Outlet', url: 'https://outlet.example', id: 'feed' },
      description: 'd', content: '<p>c</p>',
    }
    expect(isSlimRawJson(legacy)).toBe(false)
    const trimmed = slimRawJson(legacy as unknown as Article)
    expect(trimmed).toEqual({
      urlToImage: 'https://example.com/i.jpg',
      imageWidth: 10,
      source: { name: 'Outlet', url: 'https://outlet.example' },
    })
    expect(isSlimRawJson(trimmed)).toBe(true)
  })

  it('omits absent optional image dimensions after serialization', () => {
    const slim = JSON.parse(JSON.stringify(slimRawJson(makeArticle('https://example.com/a'))))
    expect(slim).not.toHaveProperty('imageWidth')
    expect(slim).not.toHaveProperty('imageHeight')
  })

  it('is idempotent: its own output round-trips as already slim', () => {
    expect(isSlimRawJson(JSON.parse(JSON.stringify(slimRawJson(full))))).toBe(true)
  })

  describe('YouTube videos', () => {
    const video: Article = {
      ...makeArticle('https://www.youtube.com/watch?v=dQw4w9WgXcQ'),
      id: 'video-dQw4w9WgXcQ',
      content: 'video description',
      urlToImage: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
      category: 'AI',
      sourceType: 'video',
      videoId: 'dQw4w9WgXcQ',
    }

    it('keeps sourceType and videoId through the stored JSON round trip', () => {
      // Same path as the INSERT: sanitize, slim, serialize; then read back
      const stored = JSON.parse(JSON.stringify(slimRawJson(sanitizeArticleText(video))))
      expect(stored.sourceType).toBe('video')
      expect(stored.videoId).toBe('dQw4w9WgXcQ')
      expect(stored).not.toHaveProperty('content')
      expect(isSlimRawJson(stored)).toBe(true)
    })

    it('re-slimming stored video raw_json keeps the video fields', () => {
      const stored = JSON.parse(JSON.stringify(slimRawJson(video)))
      expect(JSON.parse(JSON.stringify(slimRawJson(stored)))).toEqual(stored)
    })

    it('adds no keys to RSS articles', () => {
      const slim = JSON.parse(JSON.stringify(slimRawJson(makeArticle('https://example.com/a'))))
      expect(slim).not.toHaveProperty('sourceType')
      expect(slim).not.toHaveProperty('videoId')
    })
  })
})

describe('isSlimRawJson', () => {
  it('rejects raw_json still carrying body text keys', () => {
    expect(isSlimRawJson({ urlToImage: 'i', content: 'text' })).toBe(false)
    expect(isSlimRawJson({ urlToImage: 'i', description: 'text' })).toBe(false)
  })

  it('rejects keys a column already holds', () => {
    expect(isSlimRawJson({ id: 'a1', title: 't', source: { name: 'Test' } })).toBe(false)
  })

  it('rejects extra keys nested in source', () => {
    expect(isSlimRawJson({ source: { name: 'Test', url: 'u', feed: 'rss' } })).toBe(false)
  })

  it('rejects empty values the trim would drop', () => {
    expect(isSlimRawJson({ urlToImage: '', source: { name: 'Test' } })).toBe(false)
    expect(isSlimRawJson({})).toBe(false)
  })

  it('accepts a subset of the slim keys in any key order (jsonb reorders keys)', () => {
    expect(isSlimRawJson({ source: { url: 'u', name: 'Test' }, imageWidth: 3 })).toBe(true)
  })

  it('treats SQL-null-like and non-object values as nothing to do', () => {
    for (const v of [null, 'x', 3, [1]]) expect(isSlimRawJson(v)).toBe(true)
  })
})

describe('toDate', () => {
  const now = new Date('2026-11-22T12:00:00.000Z')

  it('clamps a future date to now', () => {
    expect(toDate('2026-11-26T00:00:00Z', now)).toBe(now.toISOString())
  })

  it('leaves a past date unchanged', () => {
    expect(toDate('2026-11-20T08:00:00Z', now)).toBe('2026-11-20T08:00:00.000Z')
  })

  it('falls back to now for a missing or invalid date', () => {
    expect(toDate('', now)).toBe(now.toISOString())
    expect(toDate('garbage', now)).toBe(now.toISOString())
  })
})

describe('articleSourceSlug', () => {
  it('slugs RSS articles by outlet as before', () => {
    expect(articleSourceSlug(makeArticle('https://www.reuters.com/world/x'))).toBe(
      sourceSlug('Test', ['https://example.com', 'https://www.reuters.com/world/x'])
    )
  })

  it('slugs a video by its channel, not by youtube.com', () => {
    const video: Article = {
      ...makeArticle('https://www.youtube.com/watch?v=dQw4w9WgXcQ'),
      source: { name: 'Alpha', url: 'https://www.youtube.com/channel/UCaaaaaaaaaaaaaaaaaaaaaa' },
      sourceType: 'video',
      videoId: 'dQw4w9WgXcQ',
    }
    const other: Article = {
      ...video,
      source: { name: 'Beta', url: 'https://www.youtube.com/channel/UCbbbbbbbbbbbbbbbbbbbbbb' },
    }
    expect(articleSourceSlug(video)).toBe('youtube-ucaaaaaaaaaaaaaaaaaaaaaa')
    expect(articleSourceSlug(other)).not.toBe(articleSourceSlug(video))
  })
})
