'use client'

import { useSyncExternalStore } from 'react'

const MINUTE = 60_000

// One shared minute tick for every time on the page
let now = 0
const listeners = new Set<() => void>()
let timer: ReturnType<typeof setInterval> | undefined

function subscribe(listener: () => void) {
  listeners.add(listener)
  if (!timer) {
    now = Date.now()
    timer = setInterval(() => {
      now = Date.now()
      listeners.forEach((notify) => notify())
    }, MINUTE)
  }
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) {
      clearInterval(timer)
      timer = undefined
    }
  }
}

/** The current time to the minute; 0 in prebuilt HTML, which cannot know it. */
function useNow(): number {
  return useSyncExternalStore(
    subscribe,
    () => now || (now = Date.now()),
    () => 0
  )
}

export function relativeTime(iso: string, nowMs: number): string {
  const minutes = Math.max(0, Math.round((nowMs - Date.parse(iso)) / MINUTE))
  if (Number.isNaN(minutes)) return ''
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours} hr ago`
  const days = Math.round(hours / 24)
  return days === 1 ? 'yesterday' : `${days} days ago`
}

/** "3 hr ago" for the reader; the plain UTC date until the page is live. */
export function TimeAgo({ iso }: { iso: string }) {
  const nowMs = useNow()
  const time = Date.parse(iso)
  if (Number.isNaN(time)) return null
  const fallback = new Date(time).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  })
  return <time dateTime={iso}>{nowMs ? relativeTime(iso, nowMs) : fallback}</time>
}

/** The reader's own date, long form. Empty (but holding its line) until live. */
export function Today() {
  const nowMs = useNow()
  return (
    <span className="inline-block min-h-[1lh]">
      {nowMs
        ? new Date(nowMs).toLocaleDateString('en-US', {
            weekday: 'long',
            month: 'long',
            day: 'numeric',
          })
        : null}
    </span>
  )
}
