import type { Article, StoryCluster } from '@/types'
import { ENV_DEFAULTS, envNumber } from '@/lib/config/env'
import { inferImageDimsFromUrl, isBelowMin } from '@/lib/images/imageProviders'
import {
  dominantCategory,
  isUsableClusterSummary,
  parseCategoryDigestSummary,
  topicForCategory,
  type CategoryDigest,
} from '@/lib/utils'
import { outletOf } from './outletName'
import type { HomepageData } from './types'

/** One outlet's report inside a story. */
export interface FrontPageReport {
  title: string
  url: string
  outlet: string
  at: string
  video?: true
}

export interface FrontPageImage {
  url: string
  /** The outlet the picture came with, when known. */
  outlet?: string
}

export interface FrontPageStory {
  id: string
  title: string
  /** One sentence; '' when none is stored. */
  short: string
  /** The full stored summary; '' when none is stored. */
  summary: string
  topic: string
  updatedAt: string
  /** Distinct outlets; reports can be more, since an outlet may file several. */
  outletCount: number
  /** Newest first. */
  reports: FrontPageReport[]
  /** Best candidates first; the client moves down the list when one fails. */
  images: FrontPageImage[]
  relatedIds: string[]
}

export interface FrontPageTopic {
  name: string
  storyIds: string[]
  digest?: CategoryDigest
}

/**
 * What the front page and /api/homepage send to the browser. The server-side
 * HomepageData carries excerpts and unshown articles that would only add weight.
 */
export interface FrontPage {
  stories: FrontPageStory[]
  topics: FrontPageTopic[]
  digest?: CategoryDigest
  reportCount: number
  outletCount: number
  /** The newest story's time. */
  lastUpdated: string
  /** When this copy was built (epoch ms); decides whether the browser refreshes. */
  generatedAt: number
}

const MAX_IMAGES = 4
const MAX_RELATED = 4
const FALLBACK_TOPIC = 'More news'
// Refuses the image optimizer's requests, so every picture would load as a gap.
const UNFETCHABLE_IMAGE_HOSTS = new Set(['cdnph.upi.com'])

/** The host of a web address; null for anything a browser should not be sent to. */
function webHost(url: string): string | null {
  try {
    const { protocol, hostname } = new URL(url)
    return protocol === 'https:' || protocol === 'http:' ? hostname.toLowerCase() : null
  } catch {
    return null
  }
}

/** The story's usable pictures: real, large enough where the size is known, and distinct. */
function pickImages(cluster: StoryCluster): FrontPageImage[] {
  const minW = envNumber('NEXT_PUBLIC_MIN_IMAGE_WIDTH', ENV_DEFAULTS.nextPublicMinImageWidth)
  const minH = envNumber('NEXT_PUBLIC_MIN_IMAGE_HEIGHT', ENV_DEFAULTS.nextPublicMinImageHeight)
  const byUrl = new Map<string, Article>()
  for (const article of cluster.articles ?? []) {
    if (article.urlToImage && !byUrl.has(article.urlToImage)) {
      byUrl.set(article.urlToImage, article)
    }
  }
  const out: FrontPageImage[] = []
  for (const url of new Set([...(cluster.imageUrls ?? []), ...byUrl.keys()])) {
    const host = webHost(url)
    if (!host || host === 'placehold.co' || UNFETCHABLE_IMAGE_HOSTS.has(host)) continue
    const article = byUrl.get(url)
    const known = { width: article?.imageWidth, height: article?.imageHeight }
    if (isBelowMin(known, minW, minH) || isBelowMin(inferImageDimsFromUrl(url), minW, minH)) {
      continue
    }
    out.push({ url, ...(article && { outlet: outletOf(article).name }) })
    if (out.length === MAX_IMAGES) break
  }
  return out
}

/** Removes the outlet a feed appends to its headline ("… - ABC News"). */
function withoutOutletSuffix(title: string, outlets: Iterable<string>): string {
  const match = title.match(/^(.{12,}?)\s+[-–—|]\s+([^-–—|]{2,40})$/)
  if (!match) return title
  const suffix = match[2].trim().toLowerCase()
  return [...outlets].some((name) => name.toLowerCase() === suffix) ? match[1] : title
}

const HEADLINE_FILLER = new Set(
  ('about after against ahead amid back been before being could does down during first from have ' +
    'high into just last latest less like made make many more most much near news over people ' +
    'plan report says still than that their them then there these they this those time today ' +
    'under until what when where which while will with without year years your').split(' ')
)

function headlineWords(title: string): Set<string> {
  const words = title.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? []
  return new Set(words.filter((word) => !HEADLINE_FILLER.has(word)))
}

/**
 * Related links are computed on whole-article similarity, which also pairs
 * stories that only share a genre (two unrelated legal settlements). A reader
 * should see the connection, so the two headlines must share a telling word.
 */
function visiblyRelated(a: string, b: string): boolean {
  const words = headlineWords(b)
  return [...headlineWords(a)].some((word) => words.has(word))
}

function digestOrUndefined(text: string | undefined): CategoryDigest | undefined {
  const digest = parseCategoryDigestSummary(text)
  return digest.lede || digest.takeaways.length > 0 ? digest : undefined
}

export function toFrontPage(data: HomepageData, now = Date.now()): FrontPage {
  const outlets = new Set<string>()
  const stories: FrontPageStory[] = []
  const titles = new Map<string, string>()
  for (const cluster of data.storyClusters) {
    if (cluster.id && cluster.articles?.some((a) => webHost(a.url))) titles.set(cluster.id, cluster.clusterTitle)
  }

  for (const cluster of data.storyClusters) {
    const articles = (cluster.articles ?? []).filter((a) => webHost(a.url))
    if (!cluster.id || articles.length === 0) continue
    const storyOutlets = new Set<string>()
    const reports = articles
      .map((article): FrontPageReport => {
        const outlet = outletOf(article)
        storyOutlets.add(outlet.slug)
        outlets.add(outlet.slug)
        return {
          title: withoutOutletSuffix(article.title, [outlet.name]),
          url: article.url,
          outlet: outlet.name,
          at: article.publishedAt,
          ...(article.sourceType === 'video' && { video: true as const }),
        }
      })
      .sort((a, b) => b.at.localeCompare(a.at))
    const category = dominantCategory(cluster)?.trim()
    stories.push({
      id: cluster.id,
      title: withoutOutletSuffix(cluster.clusterTitle, new Set(reports.map((r) => r.outlet))),
      short: cluster.shortSummary?.trim() ?? '',
      summary: isUsableClusterSummary(cluster.summary)
        ? cluster.summary.replace(/\s+/g, ' ').trim()
        : '',
      topic: category ? (topicForCategory(category) ?? category) : FALLBACK_TOPIC,
      updatedAt: reports[0].at,
      outletCount: storyOutlets.size,
      reports,
      images: pickImages(cluster),
      relatedIds: (cluster.relatedClusterIds ?? [])
        .filter((id) => {
          const title = titles.get(id)
          return title !== undefined && visiblyRelated(cluster.clusterTitle, title)
        })
        .slice(0, MAX_RELATED),
    })
  }

  const byTopic = new Map<string, FrontPageStory[]>()
  for (const story of stories) {
    byTopic.set(story.topic, [...(byTopic.get(story.topic) ?? []), story])
  }
  const reportsIn = (list: FrontPageStory[]) => list.reduce((n, s) => n + s.reports.length, 0)
  const topics = [...byTopic]
    // Busiest topic first; the catch-all always last
    .sort(
      ([a, listA], [b, listB]) =>
        Number(a === FALLBACK_TOPIC) - Number(b === FALLBACK_TOPIC) ||
        reportsIn(listB) - reportsIn(listA) ||
        a.localeCompare(b)
    )
    .map(([name, list]): FrontPageTopic => {
      const digest = digestOrUndefined(data.topicDigests?.[name])
      return { name, storyIds: list.map((s) => s.id), ...(digest && { digest }) }
    })

  const digest = digestOrUndefined(data.dailyDigest)
  return {
    stories,
    topics,
    ...(digest && { digest }),
    reportCount: reportsIn(stories),
    outletCount: outlets.size,
    lastUpdated: data.lastUpdated,
    generatedAt: now,
  }
}
