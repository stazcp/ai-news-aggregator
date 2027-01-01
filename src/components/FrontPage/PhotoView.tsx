'use client'

import type { FrontPageStory } from '@/lib/homepage/frontPage'
import type { CategoryDigest } from '@/lib/utils'
import Brief from './Brief'
import PhotoWall, { WHOLE_ROWS } from './PhotoWall'
import TopStories from './TopStories'

/**
 * Everything the page's look gets. It only decides how this looks: it does not
 * fetch, read the address, or know how a story opens. Another look is another
 * component with these props.
 */
export interface FrontPageViewProps {
  /** The topic being read; '' for all. */
  topic: string
  /** The stories to show, most important first; at least one. */
  stories: FrontPageStory[]
  digest?: CategoryDigest
  /** The story the reader moved to without opening it; '' until they do. */
  chosenId: string
  chooseStory: (id: string) => void
  openStory: (id: string) => void
}

const TOP = 5

/** The picture is the page: a few stories to swipe through, then a wall of the rest. */
export default function PhotoView({
  topic,
  stories,
  digest,
  chosenId,
  chooseStory,
  openStory,
}: FrontPageViewProps) {
  const before = stories.slice(TOP, TOP + WHOLE_ROWS)
  const after = stories.slice(TOP + WHOLE_ROWS)
  return (
    <div className="space-y-6">
      <TopStories
        stories={stories.slice(0, TOP)}
        chosenId={chosenId}
        chooseStory={chooseStory}
        openStory={openStory}
      />
      {before.length > 0 && (
        <PhotoWall label="More stories" stories={before} openStory={openStory} />
      )}
      {digest && <Brief topic={topic} digest={digest} />}
      {after.length > 0 && (
        <PhotoWall label="Other stories" stories={after} openStory={openStory} />
      )}
    </div>
  )
}
