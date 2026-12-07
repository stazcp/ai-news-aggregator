import type { Article } from '@/types'
import { deterministicClusters } from '../deterministicClusters'

const article = (id: string, title: string, outlet: string, minutesAgo: number): Article => ({
  id,
  title,
  description: title,
  url: `https://${outlet}.example/${id}`,
  urlToImage: '',
  publishedAt: new Date(Date.parse('2026-12-04T00:00:00Z') - minutesAgo * 60_000).toISOString(),
  source: { name: outlet, url: `https://${outlet}.example` },
  category: 'World News',
})

describe('deterministicClusters', () => {
  it('keeps newscast wraps out of every card', async () => {
    const event = 'Congress approves bill to force release of more Epstein records'
    const articles = [
      article('a1', `${event}`, 'ap', 10),
      article('a2', `House and Senate: ${event}`, 'reuters', 20),
      article('a3', `${event} after long fight`, 'nbc', 30),
      article('w1', `News Wrap: ${event}`, 'pbs', 15),
    ]
    const outletById = new Map(articles.map((a) => [a.id, a.source.name]))
    const { clusters } = await deterministicClusters(articles, outletById)
    const ids = clusters.flatMap((c) => c.articleIds)
    expect(ids).toEqual(expect.arrayContaining(['a1', 'a2', 'a3']))
    expect(ids).not.toContain('w1')
  })
})
