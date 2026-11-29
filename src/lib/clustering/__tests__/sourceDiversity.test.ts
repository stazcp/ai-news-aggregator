import { StoryCluster } from '@/types'
import { dropSingleSourceClusters, outletFromSource } from '../sourceDiversity'
import { videoSourceSlug } from '@/lib/evidence/sourceSlug'

function makeCluster(title: string, ids: string[]): StoryCluster {
  return { clusterTitle: title, articleIds: ids }
}

function outlets(map: Record<string, string>): (id: string) => string | undefined {
  return (id) => map[id]
}

describe('dropSingleSourceClusters', () => {
  it('dissolves a group whose members all come from one outlet', () => {
    const outletOf = outlets({ a: 'hacker-news', b: 'hacker-news', c: 'hacker-news' })
    const result = dropSingleSourceClusters([makeCluster('HN blob', ['a', 'b', 'c'])], outletOf)
    expect(result).toEqual([])
  })

  it('does not count a member with no known outlet as a distinct source', () => {
    const outletOf = outlets({ a: 'hacker-news', b: 'hacker-news' })
    const result = dropSingleSourceClusters([makeCluster('HN', ['a', 'b', 'x'])], outletOf)
    expect(result).toEqual([])
  })

  it('keeps a group covered by more than one outlet', () => {
    const outletOf = outlets({ a: 'reuters', b: 'bbc', c: 'reuters' })
    const cluster = makeCluster('Real story', ['a', 'b', 'c'])
    expect(dropSingleSourceClusters([cluster], outletOf)).toEqual([cluster])
  })

  it('filters only the single-outlet groups out of a mixed list', () => {
    const outletOf = outlets({ h1: 'hacker-news', h2: 'hacker-news', r1: 'reuters', b1: 'bbc' })
    const single = makeCluster('HN blob', ['h1', 'h2'])
    const multi = makeCluster('Real story', ['r1', 'b1'])
    expect(dropSingleSourceClusters([single, multi], outletOf)).toEqual([multi])
  })
})

describe('outletFromSource', () => {
  it('keeps canonical slugs as they are', () => {
    expect(outletFromSource('hacker-news')).toBe('hacker-news')
    expect(outletFromSource('reuters')).toBe('reuters')
  })

  it('treats a missing or unknown source as no outlet', () => {
    expect(outletFromSource('unknown')).toBeUndefined()
    expect(outletFromSource('')).toBeUndefined()
    expect(outletFromSource(null)).toBeUndefined()
  })

  it('normalizes a legacy raw feed title to its outlet', () => {
    expect(outletFromSource('World - CBSNews.com')).toBe('cbsnews')
  })
})

describe('YouTube channel outlets', () => {
  const chA = videoSourceSlug('https://www.youtube.com/channel/UCaaaaaaaaaaaaaaaaaaaaaa', 'Alpha')
  const chB = videoSourceSlug('https://www.youtube.com/channel/UCbbbbbbbbbbbbbbbbbbbbbb', 'Beta')

  it('re-slugs a stored channel slug to itself (outletFromSource is a no-op)', () => {
    expect(outletFromSource(chA)).toBe(chA)
    expect(outletFromSource(chB)).toBe(chB)
    expect(outletFromSource(videoSourceSlug('', 'Some Channel'))).toBe('youtube-some-channel')
  })

  it('counts two channels as two outlets, one channel as one', () => {
    const outletById = new Map([
      ['v1', outletFromSource(chA)],
      ['v2', outletFromSource(chB)],
      ['v3', outletFromSource(chA)],
    ])
    const outletOf = (id: string) => outletById.get(id)
    const twoChannels = makeCluster('two', ['v1', 'v2'])
    const oneChannel = makeCluster('one', ['v1', 'v3'])
    expect(dropSingleSourceClusters([twoChannels, oneChannel], outletOf)).toEqual([twoChannels])
  })
})
