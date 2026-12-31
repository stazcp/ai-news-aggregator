'use client'

import NextImage from 'next/image'
import { useState } from 'react'
import type { FrontPageImage } from '@/lib/homepage/frontPage'
import { cn } from '@/lib/utils'

/** The first picture that loads, and a way to say that it didn't. */
function useFirstWorking(images: FrontPageImage[]) {
  const [failed, setFailed] = useState<ReadonlySet<string>>(new Set())
  const image = images.find(({ url }) => !failed.has(url))
  const onError = () => image && setFailed((prev) => new Set(prev).add(image.url))
  return { image, onError }
}

/**
 * A story's picture filling the box behind its words, as a night camera sees
 * it: grey, and dark enough to read white words on any picture.
 */
export function StoryBackdrop({ images, priority }: { images: FrontPageImage[]; priority?: boolean }) {
  const { image, onError } = useFirstWorking(images)
  if (!image) return null
  return (
    <div aria-hidden className="absolute inset-0 -z-1 overflow-hidden">
      <NextImage
        key={image.url}
        src={image.url}
        alt=""
        fill
        sizes="(min-width: 1350px) 1302px, 100vw"
        priority={priority}
        className="object-cover contrast-125 grayscale"
        onError={onError}
      />
      <span className="absolute inset-0 bg-linear-to-t from-background/90 via-background/75 to-background/45" />
    </div>
  )
}

interface StoryImageProps {
  images: FrontPageImage[]
  sizes: string
  className?: string
  priority?: boolean
  /** Name the outlet the picture came from. */
  credit?: boolean
}

/**
 * A story's picture in a box of fixed shape, so nothing moves when it arrives.
 * A picture that fails gives way to the story's next one; when none is left the
 * box goes too. Decorative: the headline beside it says what the story is.
 */
export default function StoryImage({ images, sizes, className, priority, credit }: StoryImageProps) {
  const { image, onError } = useFirstWorking(images)
  if (!image) return null
  return (
    <figure className={cn('min-w-0', className)}>
      <div className="relative aspect-[3/2] overflow-hidden bg-muted">
        <NextImage
          key={image.url}
          src={image.url}
          alt=""
          fill
          sizes={sizes}
          priority={priority}
          className="object-cover"
          onError={onError}
        />
      </div>
      {credit && image.outlet && (
        <figcaption className="mt-1.5 text-xs text-muted-foreground">
          Picture: {image.outlet}
        </figcaption>
      )}
    </figure>
  )
}
