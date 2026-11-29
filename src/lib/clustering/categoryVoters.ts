import type { Article } from '@/types'

/**
 * The members whose category decides a cluster's category. Videos all carry
 * one fixed category, so they would outvote (or win ties against) the
 * articles' own categories: they count only when no non-video member exists.
 * Used by every place that picks a cluster category (stored story category,
 * severity, merge-time category), so they cannot disagree.
 */
export function categoryVoters<T extends Pick<Article, 'sourceType'>>(
  members: (T | null | undefined)[]
): T[] {
  const present = members.filter((a): a is T => !!a)
  const nonVideo = present.filter((a) => a.sourceType !== 'video')
  return nonVideo.length > 0 ? nonVideo : present
}
