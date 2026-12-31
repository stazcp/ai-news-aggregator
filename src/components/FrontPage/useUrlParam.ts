'use client'

import { useCallback, useSyncExternalStore } from 'react'

const CHANGED = 'frontpage:urlchange'

function subscribe(listener: () => void) {
  window.addEventListener('popstate', listener)
  window.addEventListener(CHANGED, listener)
  return () => {
    window.removeEventListener('popstate', listener)
    window.removeEventListener(CHANGED, listener)
  }
}

/** The current address with some query parameters changed ('' removes one). */
export function hrefWith(changes: Record<string, string>): string {
  const params = new URLSearchParams(window.location.search)
  for (const [name, value] of Object.entries(changes)) {
    if (value) params.set(name, value)
    else params.delete(name)
  }
  const query = params.toString()
  return `${window.location.pathname}${query ? `?${query}` : ''}`
}

/**
 * Changes the address without a server request. useSearchParams would do the
 * reading too, but it keeps the prebuilt HTML empty up to its Suspense boundary.
 */
export function setUrl(changes: Record<string, string>, mode: 'push' | 'replace') {
  const href = hrefWith(changes)
  if (mode === 'push') window.history.pushState(null, '', href)
  else window.history.replaceState(null, '', href)
  window.dispatchEvent(new Event(CHANGED))
}

/** The address of a story or topic, for a link that opens in a new tab: it keeps the view. */
export function useLinkTo(name: 'story' | 'topic', value: string): string {
  const params = new URLSearchParams()
  const view = useUrlParam('view')
  if (value) params.set(name, value)
  if (view) params.set('view', view)
  return params.size > 0 ? `/?${params}` : '/'
}

/** One query parameter, '' when absent and in prebuilt HTML. */
export function useUrlParam(name: string): string {
  const read = useCallback(
    () => new URLSearchParams(window.location.search).get(name)?.trim() ?? '',
    [name]
  )
  return useSyncExternalStore(subscribe, read, () => '')
}
