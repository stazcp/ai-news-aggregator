/**
 * @jest-environment jsdom
 */
import React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import NewsList from '../NewsList'
import type { StoryCluster } from '@/types'

jest.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
}))

// Every observed element reports visible at once, so any summary query that
// is merely enabled-by-visibility would fire.
class VisibleObserver {
  constructor(private cb: IntersectionObserverCallback) {}
  observe(el: Element) {
    this.cb([{ isIntersecting: true, target: el } as IntersectionObserverEntry], this as any)
  }
  unobserve() {}
  disconnect() {}
}

const mockFetch = jest.fn()

beforeAll(() => {
  ;(global as any).IntersectionObserver = VisibleObserver
  global.fetch = mockFetch as unknown as typeof fetch
})

beforeEach(() => {
  mockFetch.mockReset()
  mockFetch.mockResolvedValue({ ok: true, json: () => Promise.resolve({ summary: 'LIVE' }) })
})

function story(id: string, title: string): StoryCluster {
  const articles = [1, 2].map((n) => ({
    id: `${id}-a${n}`,
    title: `${title} report ${n}`,
    description: `${title} details ${n}.`,
    url: `https://example.com/${id}/${n}`,
    urlToImage: '',
    publishedAt: new Date().toISOString(),
    source: { name: n === 1 ? 'Reuters' : 'BBC', url: '' },
    category: 'Technology',
  }))
  return { id, clusterTitle: title, articleIds: articles.map((a) => a.id), articles }
}

const settle = () => new Promise((r) => setTimeout(r, 20))

/** Story ids of the /api/summarize requests made so far. */
function summarizedIds(): string[] {
  return mockFetch.mock.calls
    .filter(([url]) => url === '/api/summarize')
    .map(([, init]) => JSON.parse((init as RequestInit).body as string).id)
}

describe('NewsList', () => {
  it('does not carry an expanded card over to a different story after the list changes', async () => {
    const lead = story('st-1', 'Lead story')
    const opened = story('st-2', 'Chip export rules')
    const other = story('st-3', 'Storm hits the coast')
    const replacement = story('st-4', 'Central bank holds rates')

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = render(
      <QueryClientProvider client={client}>
        <NewsList storyClusters={[lead, opened, other]} />
      </QueryClientProvider>
    )

    // The reader opens the second card.
    fireEvent.click(screen.getByLabelText('Open cluster: Chip export rules'))
    await settle()
    expect(screen.queryByLabelText('Open cluster: Chip export rules')).toBeNull()

    // Topic switch: a different story now sits in the second slot, and the
    // opened story moved to the third.
    mockFetch.mockClear()
    view.rerender(
      <QueryClientProvider client={client}>
        <NewsList storyClusters={[lead, replacement, opened]} />
      </QueryClientProvider>
    )
    await settle()

    // The story now in the opened slot is collapsed and was never summarised…
    expect(screen.getByLabelText('Open cluster: Central bank holds rates')).toBeTruthy()
    expect(summarizedIds()).not.toContain('st-4')
    // …and the story the reader opened is still open, wherever it moved.
    expect(screen.queryByLabelText('Open cluster: Chip export rules')).toBeNull()
  })

  function renderList(initial: StoryCluster[]) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = render(
      <QueryClientProvider client={client}>
        <NewsList storyClusters={initial} />
      </QueryClientProvider>
    )
    return (next: StoryCluster[]) =>
      view.rerender(
        <QueryClientProvider client={client}>
          <NewsList storyClusters={next} />
        </QueryClientProvider>
      )
  }
  const isCollapsed = (title: string) => !!screen.queryByLabelText(`Open cluster: ${title}`)

  it('re-derives expansion when a story moves into or out of the first slot', async () => {
    const a = story('st-1', 'Alpha')
    const b = story('st-2', 'Bravo')
    const c = story('st-3', 'Charlie')
    const rerender = renderList([a, b, c])
    expect(isCollapsed('Alpha')).toBe(false) // the first card opens on load
    fireEvent.click(screen.getByLabelText('Open cluster: Bravo'))
    await settle()

    // Bravo takes the first slot; Alpha, opened only because it was first, closes.
    rerender([b, a, c])
    await settle()
    expect(isCollapsed('Bravo')).toBe(false)
    expect(isCollapsed('Alpha')).toBe(true)

    // Back again: Bravo was opened by the reader, so it stays open off slot 1.
    rerender([a, b, c])
    await settle()
    expect(isCollapsed('Bravo')).toBe(false)
    expect(isCollapsed('Charlie')).toBe(true)
  })

  it('collapses More Stories cards when the section is hidden, and keeps a reader-opened one across sections', async () => {
    const stories = Array.from({ length: 6 }, (_, i) => story(`st-${i + 1}`, `Story ${i + 1}`))
    const rerender = renderList(stories)

    fireEvent.click(screen.getByText('More Stories'))
    fireEvent.click(screen.getByLabelText('Open cluster: Story 5'))
    await settle()
    expect(isCollapsed('Story 5')).toBe(false)

    // Hide and show again: the More Stories card comes back collapsed.
    fireEvent.click(screen.getByText('More Stories'))
    fireEvent.click(screen.getByText('More Stories'))
    expect(isCollapsed('Story 5')).toBe(true)

    // Opened in More Stories, then moved into Top Stories by a list change.
    fireEvent.click(screen.getByLabelText('Open cluster: Story 6'))
    await settle()
    rerender([stories[0], stories[5], stories[1], stories[2], stories[3], stories[4]])
    await settle()
    expect(isCollapsed('Story 6')).toBe(false)
    expect(isCollapsed('Story 2')).toBe(true)
  })
})
