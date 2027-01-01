'use client'

import { useSyncExternalStore } from 'react'
import { DEFAULT_THEME, THEMES, THEME_KEY, type ThemeId } from '@/lib/themes'

const CHANGED = 'themechange'

function subscribe(listener: () => void) {
  window.addEventListener(CHANGED, listener)
  return () => window.removeEventListener(CHANGED, listener)
}

function choose(id: ThemeId) {
  document.documentElement.dataset.theme = id
  try {
    localStorage.setItem(THEME_KEY, id)
  } catch {
    // Storage is blocked: the theme lasts until the page is left
  }
  window.dispatchEvent(new Event(CHANGED))
}

export default function ThemePicker() {
  const active = useSyncExternalStore(
    subscribe,
    () => document.documentElement.dataset.theme ?? DEFAULT_THEME,
    () => DEFAULT_THEME
  )
  return (
    <div role="group" aria-label="Theme" className="-mr-2 flex">
      {THEMES.map(({ id, label, swatch }) => (
        <button
          key={id}
          type="button"
          aria-pressed={id === active}
          onClick={() => choose(id)}
          className="group flex h-11 min-w-11 cursor-pointer items-center justify-center gap-2 px-2 text-sm font-semibold text-muted-foreground hover:text-foreground aria-pressed:text-foreground"
        >
          <span
            aria-hidden
            className="size-4 rounded-full outline-offset-3 group-aria-pressed:outline-2 group-aria-pressed:outline-foreground"
            style={{ background: swatch }}
          />
          <span className="max-sm:sr-only">{label}</span>
        </button>
      ))}
    </div>
  )
}
