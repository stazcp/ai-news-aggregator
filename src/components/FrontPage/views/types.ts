import type { ComponentType } from 'react'
import type { FrontPage, FrontPageStory } from '@/lib/homepage/frontPage'
import type { CategoryDigest } from '@/lib/utils'

/**
 * Everything a view gets. A view only decides how this looks: it does not
 * fetch, read the address, or know how a story opens.
 */
export interface FrontPageViewProps {
  page: FrontPage
  /** The topic being read; '' for all. */
  topic: string
  /** The stories to show, most important first; at least one. */
  stories: FrontPageStory[]
  digest?: CategoryDigest
  /** The story the reader picked to look at in the view; '' until they do. */
  chosenId: string
  chooseStory: (id: string) => void
  openStory: (id: string) => void
  selectTopic: (topic: string) => void
}

export interface FrontPageView {
  /** Used in the address (?view=). */
  id: string
  /** Its name in the switch. */
  label: string
  /** The page's headline in two parts, the second one louder. */
  title: [string, string]
  /** What the reader is looking at. */
  intro: (page: FrontPage) => string
  Component: ComponentType<FrontPageViewProps>
}
