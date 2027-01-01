import type { Article, StoryCluster } from '@/types'
import {
  dominantCategory,
  isUsableClusterSummary,
  parseCategoryDigestSummary,
  topicForCategory,
  type CategoryDigest,
} from '@/lib/utils'
import { contrastingHeadlines } from './headlines'
import { outletOf } from './outletName'
import { photoCandidates, pickPhotos, type FrontPageImage } from './photos'
import type { HomepageData } from './types'
import { webHost } from './webHost'

/** One outlet's report inside a story. */
export interface FrontPageReport {
  title: string
  url: string
  outlet: string
  at: string
  video?: true
}

export type { FrontPageImage }

/** One side of a story's comparison. */
export interface FrontPageSide {
  /** Index into the story's reports. */
  report: number
  /** The outlet's own picture; both sides have one, or neither. */
  image?: string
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
  /** The two headlines that tell it most differently; empty when all say the same. */
  sides: FrontPageSide[]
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
  outletCount: number
  /** The newest story's time. */
  lastUpdated: string
  /** When this copy was built (epoch ms); decides whether the browser refreshes. */
  generatedAt: number
}

const MAX_IMAGES = 4
const MAX_RELATED = 4
const FALLBACK_TOPIC = 'More news'

/** Removes the outlet a feed appends to its headline ("… - ABC News"). */
function withoutOutletSuffix(title: string, outlets: Iterable<string>): string {
  const match = title.match(/^(.{12,}?)\s+[-–—|]\s+([^-–—|]{2,40})$/)
  if (!match) return title
  const suffix = match[2].trim().toLowerCase()
  return [...outlets].some((name) => name.toLowerCase() === suffix) ? match[1] : title
}

const HEADLINE_FILLER = new Set(
  (
    'about after against ahead amid back been before being could does down during first from have ' +
    'high into just last latest less like made make many more most much near news over people ' +
    'plan report says still than that their them then there these they this those time today ' +
    'under until what when where which while will with without year years your'
  ).split(' ')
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

/**
 * Pictures that stand for nothing in particular: the same one on two stories
 * that have no word in common is an outlet's stock picture, not either story's.
 */
function genericPhotos(clusters: StoryCluster[]): Set<string> {
  const titles = new Map<string, string>()
  const generic = new Set<string>()
  for (const cluster of clusters) {
    for (const url of new Set(photoCandidates(cluster).map((c) => c.url))) {
      const other = titles.get(url)
      if (other === undefined) titles.set(url, cluster.clusterTitle)
      else if (!visiblyRelated(other, cluster.clusterTitle)) generic.add(url)
    }
  }
  return generic
}

/** The comparison, between outlets that sent a picture where two of them differ enough. */
function pickSides(story: FrontPageStory, photos: FrontPageImage[]): FrontPageSide[] {
  const byOutlet = new Map<string | undefined, string>()
  for (const { outlet, url, small } of photos) {
    // Best first, so an outlet's first is the one to keep
    if (!small && !byOutlet.has(outlet)) byOutlet.set(outlet, url)
  }
  const pair = (reports: FrontPageReport[]) => contrastingHeadlines({ ...story, reports }, 2)
  const pictured = pair(story.reports.filter((r) => byOutlet.has(r.outlet)))
  const withPhotos = pictured.length === 2
  const sides = withPhotos ? pictured : pair(story.reports)
  if (sides.length < 2) return []
  return sides.map((side) => ({
    report: story.reports.indexOf(side),
    ...(withPhotos && { image: byOutlet.get(side.outlet) }),
  }))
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
    if (cluster.id && cluster.articles?.some((a) => webHost(a.url)))
      titles.set(cluster.id, cluster.clusterTitle)
  }

  const generic = genericPhotos(data.storyClusters)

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
    const photos = pickPhotos(cluster, data.photoVerdicts ?? {}, generic)
    const story: FrontPageStory = {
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
      images: photos.slice(0, MAX_IMAGES),
      sides: [],
      relatedIds: (cluster.relatedClusterIds ?? [])
        .filter((id) => {
          const title = titles.get(id)
          return title !== undefined && visiblyRelated(cluster.clusterTitle, title)
        })
        .slice(0, MAX_RELATED),
    }
    story.sides = pickSides(story, photos)
    stories.push(story)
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
      return {
        name,
        storyIds: list.map((s) => s.id),
        ...(digest && { digest }),
      }
    })

  const digest = digestOrUndefined(data.dailyDigest)
  return {
    stories,
    topics,
    ...(digest && { digest }),
    outletCount: outlets.size,
    lastUpdated: data.lastUpdated,
    generatedAt: now,
  }
}
