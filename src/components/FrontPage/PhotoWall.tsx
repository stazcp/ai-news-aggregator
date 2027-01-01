'use client'

import { useMemo } from 'react'
import type { FrontPageStory } from '@/lib/homepage/frontPage'
import { briefHeadline } from '@/lib/homepage/headlines'
import { cn, plural } from '@/lib/utils'
import { Photo, Print, useStoryPhoto } from './StoryImage'
import StoryLink from './StoryLink'
import { GROUNDS, Poster } from './StoryParts'

/** One wide tile in every five fills whole rows of two columns, and of four every ten. */
const WIDE_EVERY = 5
export const WHOLE_ROWS = 10

function Tile({
  story,
  ground,
  wide,
  openStory,
}: {
  story: FrontPageStory
  ground: string
  wide: boolean
  openStory: (id: string) => void
}) {
  const { photo, onError } = useStoryPhoto(story.images)
  const brief = useMemo(() => briefHeadline(story), [story])
  const outlets = plural(story.outletCount, 'outlet')
  return (
    <li
      className={cn(
        'relative',
        wide
          ? 'col-span-2 aspect-[16/11] lg:aspect-auto lg:before:block lg:before:pt-[60%]'
          : 'aspect-[4/5]'
      )}
    >
      <StoryLink
        story={story}
        onOpen={openStory}
        className="group absolute inset-0 block overflow-hidden bg-card -outline-offset-4"
      >
        {photo && !photo.small ? (
          <>
            <Photo
              url={photo.url}
              sizes={
                wide
                  ? '(min-width: 1200px) 600px, (min-width: 1024px) 50vw, 100vw'
                  : // A wide picture fills a tall tile by its height, so it is drawn about twice as wide
                    '(min-width: 1200px) 560px, (min-width: 1024px) 47vw, 70vw'
              }
              onError={onError}
            />
            <span className="shade absolute inset-x-0 bottom-0 block px-3 pt-16 pb-3 text-white">
              <span className="block text-sm font-semibold">{outlets}</span>
              <span
                className={cn(
                  'display mt-0.5 underline-offset-4 group-hover:underline',
                  wide
                    ? 'line-clamp-5 text-2xl'
                    : 'line-clamp-7 text-base min-[360px]:text-lg sm:text-xl'
                )}
              >
                {wide ? story.title : brief}
              </span>
            </span>
          </>
        ) : (
          <Poster
            text={brief}
            shape={photo ? (wide ? 1 : 0.72) : wide ? 0.5 : 1}
            ground={ground}
            beside={wide}
            print={
              photo && (
                <Print
                  url={photo.url}
                  onError={onError}
                  className={wide ? 'mt-1 w-[42%] self-start' : 'w-1/2'}
                />
              )
            }
            below={outlets}
          />
        )}
      </StoryLink>
    </li>
  )
}

/** Stories as a wall of pictures. */
export default function PhotoWall({
  label,
  stories,
  openStory,
}: {
  label: string
  stories: FrontPageStory[]
  openStory: (id: string) => void
}) {
  // On a phone, a last tile with no neighbour is widened to fill its row
  const alone = [2, 4].includes(stories.length % WIDE_EVERY) ? stories.length - 1 : -1
  return (
    <ul aria-label={label} className="lg:gutter grid grid-cols-2 gap-[3px] lg:grid-cols-4">
      {stories.map((story, i) => (
        <Tile
          key={story.id}
          story={story}
          ground={GROUNDS[i % GROUNDS.length]}
          wide={i % WIDE_EVERY === 0 || i === alone}
          openStory={openStory}
        />
      ))}
    </ul>
  )
}
