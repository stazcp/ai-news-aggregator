import { Article, StoryCluster } from '@/types'
import { categoryVoters } from '../categoryVoters'
import { computeSeverity } from '../severity'
import { dominantCategory } from '../textCluster'

let n = 0
function member(category: string, sourceType?: 'rss' | 'video'): Article {
  n++
  return {
    id: `m${n}`,
    title: `t${n}`,
    url: `https://example.com/${n}`,
    urlToImage: '',
    publishedAt: '2026-11-28T00:00:00.000Z',
    source: { name: 's', url: '' },
    category,
    ...(sourceType ? { sourceType } : {}),
  }
}

describe('categoryVoters', () => {
  it('drops videos when a non-video member exists', () => {
    const a = member('Politics')
    expect(categoryVoters([member('AI', 'video'), a, undefined])).toEqual([a])
  })

  it('keeps all members when every one is a video', () => {
    const v = [member('AI', 'video'), member('AI', 'video')]
    expect(categoryVoters(v)).toEqual(v)
  })

  it('treats rss and unset sourceType as non-video', () => {
    const a = member('Tech', 'rss')
    const b = member('Tech')
    expect(categoryVoters([a, b, member('AI', 'video')])).toEqual([a, b])
  })
})

describe('videos do not decide a mixed cluster category', () => {
  const mixed = () => [member('AI', 'video'), member('AI', 'video'), member('Politics')]

  it('computeSeverity uses the article category, not the videos\' "AI"', () => {
    const cluster: StoryCluster = { clusterTitle: 'x', articleIds: [], articles: mixed() }
    const severity = computeSeverity(cluster)
    expect(severity.reasons).toEqual(['Politics'])
    expect(severity.level).toBe(3)
  })

  it('computeSeverity still uses videos when the cluster is only videos', () => {
    const cluster: StoryCluster = {
      clusterTitle: 'x',
      articleIds: [],
      articles: [member('AI', 'video'), member('AI', 'video')],
    }
    expect(computeSeverity(cluster).reasons).toEqual(['AI'])
  })

  it('textCluster dominantCategory ignores videos in a mixed cluster', () => {
    expect(dominantCategory(mixed())).toBe('Politics')
    expect(dominantCategory([member('AI', 'video')])).toBe('AI')
  })
})
