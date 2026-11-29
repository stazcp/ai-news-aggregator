import { toClusterArticle, type ClusterArticleRow } from '../clusterInput'

const row = (raw_json: ClusterArticleRow['raw_json']): ClusterArticleRow => ({
  id: 'ev-1',
  title: 'A title',
  body: 'body text',
  url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
  category: 'AI',
  published_at: '2026-11-28T10:00:00.000Z',
  source: 'youtube-ucaaaaaaaaaaaaaaaaaaaaaa',
  raw_json,
})

describe('toClusterArticle', () => {
  it('maps a stored video back to sourceType video with its id', () => {
    const article = toClusterArticle(
      row({ source: { name: 'Alpha', url: '' }, sourceType: 'video', videoId: 'dQw4w9WgXcQ' })
    )
    expect(article.sourceType).toBe('video')
    expect(article.videoId).toBe('dQw4w9WgXcQ')
    expect(article.source.name).toBe('Alpha')
    expect(article.description).toBe('body text')
  })

  it('drops an unknown sourceType and a malformed videoId', () => {
    const unknown = toClusterArticle(row({ sourceType: 'podcast', videoId: 'dQw4w9WgXcQ' }))
    expect(unknown).not.toHaveProperty('sourceType')
    expect(unknown).not.toHaveProperty('videoId')
    const badId = toClusterArticle(row({ sourceType: 'video', videoId: 'short' }))
    expect(badId.sourceType).toBe('video')
    expect(badId).not.toHaveProperty('videoId')
  })

  it('leaves RSS and pruned rows without media fields, as before', () => {
    for (const raw of [{ urlToImage: 'https://example.com/i.jpg' }, null]) {
      const article = toClusterArticle(row(raw))
      expect(article).not.toHaveProperty('sourceType')
      expect(article).not.toHaveProperty('videoId')
    }
    expect(toClusterArticle({ ...row(null), category: null }).category).toBe('Other')
  })
})
