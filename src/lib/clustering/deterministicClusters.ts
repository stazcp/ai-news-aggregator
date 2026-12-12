import type { Article, StoryCluster } from '@/types'
import { computeSeverity, scoreCluster } from './severity'
import { dropSingleSourceClusters } from './sourceDiversity'
import { mergeClustersByTitle, preClusterArticles } from './textCluster'
import {
  mergeClustersByEmbedding,
  type EmbeddingMergeStats,
  type MergeLogEntry,
} from './embeddingMerge'
import type { MergeJudge } from './mergeJudge'
import { isNewscastWrapHeadline, isShoppingRoundupHeadline } from './roundups'
import { ENV_DEFAULTS, envInt, envNumber } from '@/lib/config/env'

/** Newest first, ties by id: the one article order every pass uses. */
export function newestFirst(articles: Article[]): Article[] {
  return [...articles].sort(
    (a, b) =>
      Date.parse(b.publishedAt) - Date.parse(a.publishedAt) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  )
}

/**
 * A vector lookup that withholds shopping-roundup articles (roundups.ts), so
 * recurring deal posts can neither seed, join nor attach in the embedding
 * merge.
 */
export function withholdRoundupVectors(
  vectorOf: (id: string) => Float32Array | null | undefined,
  headlineOf: (id: string) => string
): (id: string) => Float32Array | null | undefined {
  return (id) => (isShoppingRoundupHeadline(headlineOf(id)) ? undefined : vectorOf(id))
}

/**
 * The clustering the ingest runs: TF-IDF seeds, single-outlet seeds
 * dissolved, title merge, then the same-event merge on stored MiniLM vectors
 * (embeddingMerge: embeddings propose, the optional LLM `judge` confirms,
 * deterministic rules are the fallback), then category severity and score.
 * Shopping-roundup articles (roundups.ts) keep their TF-IDF clustering but
 * their vectors are withheld from the embedding merge, so recurring deal
 * posts cannot seed or join a merge. Newscast wraps (roundups.ts) are left
 * out altogether: one programme spans many stories, so it would pull
 * unrelated events into a card. With no vectors at all the embedding
 * step is a no-op. outletById maps article id -> canonical outlet slug.
 */
export async function deterministicClusters(
  articles: Article[],
  outletById: Map<string, string | undefined>,
  vectors: Map<string, Float32Array> = new Map(),
  options: { judge?: MergeJudge | null } = {}
): Promise<{
  clusters: StoryCluster[]
  stats: EmbeddingMergeStats
  log: MergeLogEntry[]
  titled: number
}> {
  const ordered = newestFirst(articles).filter((a) => !isNewscastWrapHeadline(a.title ?? ''))
  const seeds = preClusterArticles(ordered, {
    threshold: envNumber('PRECLUSTER_THRESHOLD', ENV_DEFAULTS.preclusterThreshold),
    minSize: envInt('PRECLUSTER_MIN_SIZE', ENV_DEFAULTS.preclusterMinSize),
    maxGroup: envInt('PRECLUSTER_MAX_GROUP', ENV_DEFAULTS.preclusterMaxGroup),
  })
  const diverse = dropSingleSourceClusters(seeds, (id) => outletById.get(id))
  const titled = mergeClustersByTitle(diverse, {
    threshold: envNumber('CLUSTER_TITLE_MERGE', ENV_DEFAULTS.clusterTitleMerge),
  })
  const articleById = new Map(articles.map((a) => [a.id, a]))
  const { clusters: merged, stats, log } = await mergeClustersByEmbedding(
    titled,
    ordered.map((a) => a.id),
    {
      vectorOf: withholdRoundupVectors(
        (id) => vectors.get(id),
        (id) => articleById.get(id)?.title ?? ''
      ),
      publishedAtOf: (id) => Date.parse(articleById.get(id)?.publishedAt ?? ''),
      headlineOf: (id) => articleById.get(id)?.title ?? '',
      outletOf: (id) => outletById.get(id),
    },
    { judge: options.judge ?? null }
  )
  const clusters = merged
    .map((cluster) => {
      const members = cluster.articleIds
        .map((id) => articleById.get(id))
        .filter(Boolean) as Article[]
      const { ambiguous: _drop, ...severity } = computeSeverity({ ...cluster, articles: members })
      const imageUrls = [
        ...new Set(
          members.map((a) => a.urlToImage).filter((u) => u && !u.includes('placehold.co'))
        ),
      ].slice(0, 4)
      // Scored with its images attached: scoring before imageUrls existed
      // gave every cluster the no-image penalty.
      const withMeta: StoryCluster = { ...cluster, articles: members, severity, imageUrls }
      return { ...withMeta, score: scoreCluster(withMeta) }
    })
    .filter((c) => (c.articles?.length || 0) >= 2)
    .sort(
      (a, b) =>
        (b.score || 0) - (a.score || 0) ||
        (a.articleIds[0] < b.articleIds[0] ? -1 : a.articleIds[0] > b.articleIds[0] ? 1 : 0)
    )
  return { clusters, stats, log, titled: titled.length }
}
