import type { Article, StoryCluster } from '@/types'

/** The homepage payload the UI renders, assembled from Postgres by dbHomepage. */
export interface HomepageData {
  storyClusters: StoryCluster[]
  unclusteredArticles: Article[]
  rateLimitMessage: string | null
  topics: string[]
  lastUpdated: string
  /** Stored whole-day digest JSON for the default "Summary of the Day". */
  dailyDigest?: string
  /** Stored digest JSON by UI topic name. Absent on snapshots cached before it existed. */
  topicDigests?: Record<string, string>
}
