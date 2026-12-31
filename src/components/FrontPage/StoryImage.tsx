'use client'

import NextImage from 'next/image'
import { useState } from 'react'
import type { FrontPageImage } from '@/lib/homepage/frontPage'
import { cn } from '@/lib/utils'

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
  const [failed, setFailed] = useState<ReadonlySet<string>>(new Set())
  const image = images.find(({ url }) => !failed.has(url))
  if (!image) return null
  return (
    <figure className={cn('min-w-0', className)}>
      <div className="relative aspect-[3/2] overflow-hidden rounded-lg bg-muted">
        <NextImage
          key={image.url}
          src={image.url}
          alt=""
          fill
          sizes={sizes}
          priority={priority}
          className="object-cover"
          onError={() => setFailed((prev) => new Set(prev).add(image.url))}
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
