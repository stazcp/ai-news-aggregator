import type { Article, StoryCluster } from '@/types'
import { toFrontPage } from '../frontPage'
import type { HomepageData } from '../types'

let n = 0
function article(source: string, category: string, extra: Partial<Article> = {}): Article {
  n += 1
  return {
    id: `a${n}`,
    title: `Report ${n}`,
    description: 'EXCERPT',
    url: `https://${source.toLowerCase().replace(/\W/g, '')}.com/${n}`,
    urlToImage: '',
    publishedAt: '2026-12-30T10:00:00.000Z',
    source: { name: source, url: '' },
    category,
    ...extra,
  }
}

function cluster(
  id: string,
  title: string,
  articles: Article[],
  extra: Partial<StoryCluster> = {}
) {
  return { id, clusterTitle: title, articleIds: articles.map((a) => a.id), articles, ...extra }
}

function data(storyClusters: StoryCluster[], extra: Partial<HomepageData> = {}): HomepageData {
  return {
    storyClusters,
    unclusteredArticles: [article('Reuters', 'World', { title: 'UNSHOWN' })],
    rateLimitMessage: null,
    topics: [],
    lastUpdated: '2026-12-30T11:00:00.000Z',
    ...extra,
  }
}

describe('toFrontPage', () => {
  it('counts outlets, not reports, and lists reports newest first', () => {
    const page = toFrontPage(
      data([
        cluster('st-1', 'Storm', [
          article('Reuters', 'World News', { publishedAt: '2026-12-30T08:00:00.000Z' }),
          article('Reuters', 'World News', { publishedAt: '2026-12-30T10:00:00.000Z' }),
          article('BBC News', 'US News', { publishedAt: '2026-12-30T09:00:00.000Z' }),
        ]),
      ])
    )
    const [story] = page.stories
    expect(story.outletCount).toBe(2)
    expect(story.reports.map((r) => r.at.slice(11, 13))).toEqual(['10', '09', '08'])
    expect(story.updatedAt).toBe('2026-12-30T10:00:00.000Z')
    expect(page.outletCount).toBe(2)
  })

  it('sends no excerpt and no unshown article', () => {
    const json = JSON.stringify(
      toFrontPage(data([cluster('st-1', 'Storm', [article('Reuters', 'World')])]))
    )
    expect(json).not.toMatch(/EXCERPT|UNSHOWN/)
  })

  it('puts every story in exactly one topic, busiest first, uncategorised last', () => {
    const page = toFrontPage(
      data([
        cluster('st-1', 'One', [
          article('A', ''),
          article('B', ''),
          article('C', ''),
          article('D', ''),
        ]),
        cluster('st-2', 'Two', [article('A', 'Technology')]),
        cluster('st-3', 'Three', [article('A', 'World News'), article('B', 'World News')]),
        cluster('st-4', 'Four', [article('A', 'Technology'), article('B', 'Technology')]),
      ])
    )
    expect(page.topics).toEqual([
      { name: 'Technology', storyIds: ['st-2', 'st-4'] },
      { name: 'World', storyIds: ['st-3'] },
      { name: 'More news', storyIds: ['st-1'] },
    ])
  })

  it('carries stored digests and drops unusable summaries', () => {
    const page = toFrontPage(
      data(
        [
          cluster('st-1', 'One', [article('A', 'Technology')], {
            summary: 'Headline one • Headline two',
          }),
        ],
        {
          dailyDigest: JSON.stringify({ lede: 'The day.', takeaways: ['One.'] }),
          topicDigests: { Technology: JSON.stringify({ lede: 'Tech.', takeaways: [] }) },
        }
      )
    )
    expect(page.digest).toEqual({ lede: 'The day.', takeaways: ['One.'] })
    expect(page.topics[0].digest).toEqual({ lede: 'Tech.', takeaways: [] })
    expect(page.stories[0].summary).toBe('')
  })

  it('offers only usable pictures, each once, with their outlet', () => {
    const good = 'https://img.example.com/good.jpg'
    const page = toFrontPage(
      data([
        cluster(
          'st-1',
          'One',
          [
            article('Reuters', 'World', { urlToImage: good, imageWidth: 1200, imageHeight: 800 }),
            article('BBC News', 'World', {
              urlToImage: 'https://img.example.com/tiny.jpg',
              imageWidth: 90,
            }),
            article('UPI', 'World', { urlToImage: 'https://cdnph.upi.com/x.jpg' }),
          ],
          { imageUrls: ['https://placehold.co/600x400', good, 'javascript:alert(1)', 'not a url'] }
        ),
      ])
    )
    expect(page.stories[0].images).toEqual([{ url: good, outlet: 'Reuters' }])
  })

  describe('pictures', () => {
    const url = (name: string) => `https://img.example.com/${name}.jpg`
    const from = (source: string, name: string, extra: Partial<Article> = {}) =>
      article(source, 'World', { urlToImage: url(name), ...extra })
    const images = (articles: Article[], photoVerdicts = {}) =>
      toFrontPage(data([cluster('st-1', 'One', articles)], { photoVerdicts })).stories[0].images

    it('puts good ones first, another outlet before a second of the same, and leaves logos out', () => {
      const articles = [
        from('Reuters', 'logo'),
        from('Reuters', 'blurry'),
        from('BBC News', 'b1'),
        from('BBC News', 'b2'),
        from('CNBC', 'c'),
      ]
      const found = images(articles, { [url('logo')]: 'logo', [url('blurry')]: 'blurry' })
      expect(found.map((i) => [i.url, !!i.small])).toEqual([
        [url('b1'), false],
        [url('c'), false],
        [url('b2'), false],
        [url('blurry'), true],
      ])
    })

    it('lists a video thumbnail that came in two sizes once', () => {
      const thumb = (size: string) => `https://i.ytimg.com/vi/abc/${size}.jpg`
      const articles = ['hqdefault', 'mqdefault'].map((size) =>
        article('BBC News', 'World', { urlToImage: thumb(size) })
      )
      expect(images(articles).map((i) => i.url)).toEqual([thumb('mqdefault')])
    })

    it('goes by the measured size over the one the feed gives', () => {
      const narrow = [from('UPI', 'x', { imageWidth: 300 })]
      expect(images(narrow)[0].small).toBe(true)
      expect(images(narrow, { [url('x')]: 'ok' })[0].small).toBeUndefined()
    })

    it('drops a picture that stories with nothing in common share', () => {
      const shared = (a: string, b: string) =>
        toFrontPage(
          data([
            cluster('st-1', a, [from('Reuters', 'same')]),
            cluster('st-2', b, [from('Reuters', 'same')]),
          ])
        ).stories.map((s) => s.images.length)
      expect(shared('Storm floods Florida coast', 'Chipmaker shares surge')).toEqual([0, 0])
      expect(shared('Storm floods Florida coast', 'Florida storm cuts power')).toEqual([1, 1])
    })
  })

  describe('the two headlines', () => {
    const titled = (source: string, title: string, picture?: string) =>
      article(source, 'World', {
        title,
        ...(picture && { urlToImage: `https://img.example.com/${picture}.jpg` }),
      })
    const only = (articles: Article[]) =>
      toFrontPage(data([cluster('st-1', 'Snap to pay $350 million', articles)])).stories[0]

    it('prefers outlets that each sent a picture, and credits each with its own', () => {
      const story = only([
        titled('Reuters', 'Snap to pay $350 million over teen addiction'),
        titled('BBC News', 'Snap settles teen addiction claims for $350 million', 'bbc'),
        titled('CNBC', 'Snap shares fall after $350 million teen settlement', 'cnbc'),
      ])
      expect(
        story.sides
          .map((s) => [story.reports[s.report].outlet, s.image?.match(/(\w+)\.jpg/)?.[1]])
          .sort()
      ).toEqual([
        ['BBC News', 'bbc'],
        ['CNBC', 'cnbc'],
      ])
    })

    it("uses an outlet's best picture when it sent several", () => {
      const story = only([
        titled('BBC News', 'Snap settles teen addiction claims for $350 million', 'best'),
        titled('BBC News', 'Snap settles teen addiction claims for $350 million', 'second'),
        titled('CNBC', 'Snap shares fall after $350 million teen settlement', 'cnbc'),
      ])
      expect(story.sides.map((s) => s.image)).toContain('https://img.example.com/best.jpg')
    })

    it('shows no picture when only one outlet sent one', () => {
      const story = only([
        titled('Reuters', 'Snap to pay $350 million over teen addiction'),
        titled('BBC News', 'Snap settles teen addiction claims for $350 million', 'bbc'),
      ])
      expect(story.sides).toHaveLength(2)
      expect(story.sides.some((s) => s.image)).toBe(false)
    })

    it('is empty with a single outlet', () => {
      expect(only([titled('Reuters', 'Snap to pay $350 million')]).sides).toEqual([])
    })
  })

  it('keeps a related story only when the headlines share a telling word', () => {
    const page = toFrontPage(
      data([
        cluster('st-1', 'Snap faces payout over youth addiction claims', [article('A', 'World')], {
          relatedClusterIds: ['st-2', 'st-3', 'st-gone'],
        }),
        cluster('st-2', 'Hyundai to pay settlement over fire-prone engines', [
          article('A', 'World'),
        ]),
        cluster('st-3', 'States weigh new rules after Snap payout', [article('A', 'World')]),
      ])
    )
    expect(page.stories[0].relatedIds).toEqual(['st-3'])
  })

  it('drops an outlet name the feed appended to the headline, and nothing else', () => {
    const titles = ['Kering CEO apologizes - ABC News', 'Pope Leo in Cuba - what we know'].map(
      (title, i) =>
        toFrontPage(
          data([
            cluster(`st-${i}`, title, [
              article('ABC News', 'World', { url: 'https://abcnews.go.com/1' }),
            ]),
          ])
        ).stories[0].title
    )
    expect(titles).toEqual(['Kering CEO apologizes', 'Pope Leo in Cuba - what we know'])
  })

  it('skips stories with no id or no reports', () => {
    const page = toFrontPage(
      data([
        cluster('st-1', 'Empty', []),
        { ...cluster('x', 'No id', [article('A', 'World')]), id: undefined },
      ])
    )
    expect(page.stories).toEqual([])
    expect(page.topics).toEqual([])
  })
})
