import type { Article, StoryCluster } from '@/types'
import { inferImageDimsFromUrl } from '@/lib/images/imageProviders'
import { ICON_WIDTH, SMALL_WIDTH, type PhotoVerdict } from '@/lib/images/photoVerdict'
import { outletOf } from './outletName'
import { webHost } from './webHost'

export interface FrontPageImage {
  url: string
  /** The outlet the picture came with, when known. */
  outlet?: string
  /** Too small or blurry to fill a tile; shown small. */
  small?: true
}

// Refuses the image optimizer's requests, so every picture would load as a gap.
const UNFETCHABLE_IMAGE_HOSTS = new Set(['cdnph.upi.com'])

/** YouTube's default thumbnail has black bars above and below; this size has none. */
const withoutBars = (url: string) =>
  url.replace(/^(https:\/\/i\.ytimg\.com\/vi\/[^/]+)\/hqdefault\.jpg/, '$1/mqdefault.jpg')

interface Candidate {
  url: string
  outlet?: string
  /** As the feed or the address gives it. */
  width?: number
}

/** Every picture a story came with that a browser could load, each once. */
export function photoCandidates(cluster: StoryCluster): Candidate[] {
  const byUrl = new Map<string, Article>()
  for (const article of cluster.articles ?? []) {
    if (article.urlToImage && !byUrl.has(article.urlToImage)) byUrl.set(article.urlToImage, article)
  }
  const out = new Map<string, Candidate>()
  for (const original of new Set([...(cluster.imageUrls ?? []), ...byUrl.keys()])) {
    const host = webHost(original)
    if (!host || host === 'placehold.co' || UNFETCHABLE_IMAGE_HOSTS.has(host)) continue
    const article = byUrl.get(original)
    const url = withoutBars(original)
    const width = url !== original ? 320 : article?.imageWidth || inferImageDimsFromUrl(url).width
    if (width && width < ICON_WIDTH) continue
    if (out.has(url)) continue
    out.set(url, {
      url,
      width,
      ...(article && { outlet: outletOf(article).name }),
    })
  }
  return [...out.values()]
}

/**
 * The story's usable pictures, best first: good ones before small or blurry
 * ones, and a different outlet's before the same outlet's second.
 */
export function pickPhotos(
  cluster: StoryCluster,
  verdicts: Record<string, PhotoVerdict>,
  generic: ReadonlySet<string>
): FrontPageImage[] {
  const outlets = new Set<string>()
  const ranks: FrontPageImage[][] = [[], [], [], []]
  for (const { url, outlet, width } of photoCandidates(cluster)) {
    const verdict = verdicts[url]
    if (verdict === 'logo' || generic.has(url)) continue
    const small = verdict ? verdict !== 'ok' : !!width && width < SMALL_WIDTH
    const repeat = !!outlet && outlets.has(outlet)
    if (outlet && !small) outlets.add(outlet)
    ranks[(small ? 2 : 0) + (repeat ? 1 : 0)].push({
      url,
      ...(outlet && { outlet }),
      ...(small && { small: true as const }),
    })
  }
  return ranks.flat()
}
