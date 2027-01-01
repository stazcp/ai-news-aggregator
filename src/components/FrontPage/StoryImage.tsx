'use client'

import NextImage from 'next/image'
import { useState } from 'react'
import type { FrontPageImage } from '@/lib/homepage/frontPage'
import { cn } from '@/lib/utils'

/**
 * The story's best picture that loads. One that fails gives way to the next;
 * with none left the caller shows the story in words.
 */
export function useStoryPhoto(images: FrontPageImage[]) {
  const [failed, setFailed] = useState<ReadonlySet<string>>(new Set())
  const photo = images.find(({ url }) => !failed.has(url))
  return {
    photo,
    onError: () => photo && setFailed((prev) => new Set(prev).add(photo.url)),
  }
}

interface PhotoProps {
  url: string
  sizes: string
  onError: () => void
  priority?: boolean
  eager?: boolean
}

/** Fills its box, which has a fixed shape, so nothing moves when it arrives. Decorative. */
export function Photo({ url, sizes, onError, priority, eager }: PhotoProps) {
  return (
    <NextImage
      key={url}
      src={url}
      alt=""
      fill
      sizes={sizes}
      priority={priority}
      {...(eager && !priority && { loading: 'eager' as const })}
      draggable={false}
      className="object-cover"
      onError={onError}
    />
  )
}

/** A small or blurry picture at a size it can bear, like a print pinned to the page. */
export function Print({
  url,
  onError,
  className,
}: {
  url: string
  onError: () => void
  className?: string
}) {
  return (
    <span
      className={cn(
        'relative block aspect-[3/2] shrink-0 -rotate-2 overflow-hidden border-4 border-white bg-muted shadow-lg shadow-black/50',
        className
      )}
    >
      <Photo url={url} sizes="200px" onError={onError} />
    </span>
  )
}
