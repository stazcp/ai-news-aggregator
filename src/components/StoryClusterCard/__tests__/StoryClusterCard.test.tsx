/**
 * @jest-environment jsdom
 */
import React from 'react'
import { render, screen, waitFor, fireEvent } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import StoryClusterCard from '../index'
import CategorySummary from '@/components/Summary/CategorySummary'
import ClusterSummary from '@/components/Summary/ClusterSummary'
import { clipAtWord, getCardSummary } from '@/lib/utils'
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

function cluster(overrides: Partial<StoryCluster> = {}): StoryCluster {
  return {
    id: 'st-1',
    clusterTitle: 'Chip export rules tighten',
    articleIds: ['a1', 'a2'],
    articles: [
      {
        id: 'a1',
        title: 'Nvidia hit by new export rules',
        description: 'Washington widened the rules on Monday.',
        url: 'https://example.com/a1',
        urlToImage: '',
        publishedAt: new Date().toISOString(),
        source: { name: 'Reuters', url: '' },
        category: 'Technology',
      },
      {
        id: 'a2',
        title: 'Supply chain braces',
        url: 'https://example.com/a2',
        urlToImage: '',
        publishedAt: new Date().toISOString(),
        source: { name: 'BBC', url: '' },
        category: 'Technology',
      },
    ],
    ...overrides,
  }
}

const otherCluster = () =>
  cluster({
    id: 'st-9',
    clusterTitle: 'Storm hits the coast',
    articleIds: ['b1'],
    articles: [{ ...cluster().articles![0], id: 'b1', title: 'Storm makes landfall' }],
  })

function renderWithQuery(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const view = render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>)
  return (next: React.ReactElement) =>
    view.rerender(<QueryClientProvider client={client}>{next}</QueryClientProvider>)
}

const settle = () => new Promise((r) => setTimeout(r, 20))

describe('StoryClusterCard', () => {
  it('renders the stored short summary without calling /api/summarize', async () => {
    renderWithQuery(
      <StoryClusterCard cluster={cluster({ shortSummary: 'Chip rules tightened this week.' })} />
    )
    expect(screen.getByText('Chip rules tightened this week.')).toBeTruthy()
    await settle()
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('renders no summary line and makes no call when nothing is stored', async () => {
    renderWithQuery(<StoryClusterCard cluster={cluster()} />)
    expect(screen.queryByText('Washington widened the rules on Monday.')).toBeNull()
    await settle()
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('first card: 0 fetches on mount and after its cluster prop changes', async () => {
    const rerender = renderWithQuery(<StoryClusterCard cluster={cluster()} isFirst />)
    await settle()
    expect(mockFetch).not.toHaveBeenCalled()
    // Headline list fallback is shown instead of a live summary
    expect(screen.getByText(/Nvidia hit by new export rules • Supply chain braces/)).toBeTruthy()

    rerender(<StoryClusterCard cluster={otherCluster()} isFirst />)
    await settle()
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('first card shows a stored long summary even when it is under 160 chars', async () => {
    const summary = 'Washington tightened chip export rules, hitting Nvidia and its suppliers.'
    renderWithQuery(<StoryClusterCard cluster={cluster({ summary })} isFirst />)
    expect(screen.getAllByText(summary).length).toBeGreaterThan(0)
    await settle()
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('non-first card still generates live when the reader expands it', async () => {
    renderWithQuery(<StoryClusterCard cluster={cluster()} />)
    await settle()
    expect(mockFetch).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: /open 2 related stories/i }))

    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1))
    expect(mockFetch.mock.calls[0][0]).toBe('/api/summarize')
  })
})

describe('StoryClusterCard layout', () => {
  const longSummary = 'A stored long summary that runs to well over one line of card text. '
    .repeat(3)
    .trim()

  it('expanded header shows only the short summary, never the long one again', async () => {
    renderWithQuery(<StoryClusterCard cluster={cluster({ summary: longSummary })} isFirst />)
    expect(screen.getAllByText(longSummary)).toHaveLength(1)
    expect(screen.getByText(/Related coverage/)).toBeTruthy()

    renderWithQuery(
      <StoryClusterCard
        cluster={cluster({ id: 'st-2', summary: longSummary, shortSummary: 'One-line version.' })}
        isFirst
      />
    )
    expect(screen.getByText('One-line version.')).toBeTruthy()
    await settle()
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('renders no collapsed band when there is neither an image nor a summary', () => {
    const { container } = render(
      <QueryClientProvider client={new QueryClient()}>
        <StoryClusterCard cluster={cluster()} />
      </QueryClientProvider>
    )
    expect(container.querySelector('.p-3')).toBeNull()
    const withSummary = render(
      <QueryClientProvider client={new QueryClient()}>
        <StoryClusterCard cluster={cluster({ shortSummary: 'Short line here.' })} />
      </QueryClientProvider>
    )
    expect(withSummary.container.querySelector('.p-3')).not.toBeNull()
  })
})

describe('ClusterSummary without the new options (origin behaviour)', () => {
  it('auto-fetches when visible and there is no stored summary', async () => {
    renderWithQuery(<ClusterSummary cluster={cluster()} eager />)
    expect(await screen.findByText('LIVE')).toBeTruthy()
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('uses a stored summary of 160+ chars without fetching', async () => {
    const summary = 'A stored summary. '.repeat(12).trim()
    renderWithQuery(<ClusterSummary cluster={cluster({ summary })} eager />)
    expect(screen.getByText(summary)).toBeTruthy()
    await settle()
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

describe('getCardSummary', () => {
  it('prefers stored short, then the stored long summary, else empty', () => {
    expect(
      getCardSummary(cluster({ shortSummary: 'Chip rules tightened.', summary: 'Long one.' }))
    ).toBe('Chip rules tightened.')
    expect(getCardSummary(cluster({ summary: 'The long summary is used next.' }))).toBe(
      'The long summary is used next.'
    )
    expect(getCardSummary(cluster({ shortSummary: '   ' }))).toBe('')
    expect(getCardSummary(cluster())).toBe('')
  })

  it('ignores the error sentinel and joined-headline filler in cluster.summary', () => {
    expect(
      getCardSummary(
        cluster({ summary: 'An error occurred while generating the cluster summary.' })
      )
    ).toBe('')
    expect(getCardSummary(cluster({ summary: 'Headline one • Headline two' }))).toBe('')
  })

  it('treats non-string summaries as absent', () => {
    expect(getCardSummary(cluster({ shortSummary: 42 as any, summary: { x: 1 } as any }))).toBe('')
    expect(
      getCardSummary(cluster({ shortSummary: null as any, summary: 'Stored long text.' }))
    ).toBe('Stored long text.')
  })

  it('clips a long summary at a word boundary to at most 240 chars', () => {
    const long = 'Lawmakers debated the measure for hours before a narrow vote. '.repeat(8).trim()
    const out = getCardSummary(cluster({ summary: long }))
    expect(out.length).toBeLessThanOrEqual(240)
    expect(out.endsWith('…')).toBe(true)
    const kept = out.slice(0, -1)
    expect(long.startsWith(kept)).toBe(true)
    expect(long[kept.length]).toMatch(/[\s.]/)
  })
})

describe('clipAtWord', () => {
  it('never cuts mid-word', () => {
    expect(clipAtWord('The decision came nearly a month after the vote was held', 30)).toBe(
      'The decision came nearly a…'
    )
    expect(clipAtWord('short', 30)).toBe('short')
  })

  it('never splits a surrogate pair at the cut', () => {
    // No spaces, so the cut lands exactly on the emoji's two code units.
    const text = `${'a'.repeat(8)}😀${'b'.repeat(10)}`
    const out = clipAtWord(text, 10)
    expect(out).toBe(`${'a'.repeat(8)}…`)
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(out)).toBe(false)
  })
})

describe('CategorySummary', () => {
  it('serves the stored daily digest for the default view without a live call', async () => {
    const digest = JSON.stringify({ lede: 'Chips set the tone today.', takeaways: [] })
    renderWithQuery(
      <CategorySummary
        clusters={[cluster()]}
        isSummaryOpen
        onClose={() => {}}
        dailyDigest={digest}
      />
    )
    expect(await screen.findByText('Chips set the tone today.')).toBeTruthy()
    expect(screen.queryByText(/articles? analyzed/)).toBeNull()
    await settle()
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('follows the stored digest prop: never stale, and origin behaviour once it is gone', async () => {
    const digest = (lede: string) => JSON.stringify({ lede, takeaways: [] })
    mockFetch.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ summary: digest('Topic lede from the API.') }),
    })
    const rerender = renderWithQuery(
      <CategorySummary
        clusters={[cluster()]}
        isSummaryOpen
        onClose={() => {}}
        dailyDigest={digest('First stored lede.')}
      />
    )
    expect(await screen.findByText('First stored lede.')).toBeTruthy()

    // A homepage refetch brings a newer stored digest: it replaces the old one.
    rerender(
      <CategorySummary
        clusters={[cluster()]}
        isSummaryOpen
        onClose={() => {}}
        dailyDigest={digest('Second stored lede.')}
      />
    )
    expect(await screen.findByText('Second stored lede.')).toBeTruthy()
    expect(screen.queryByText('First stored lede.')).toBeNull()
    expect(mockFetch).not.toHaveBeenCalled()

    // Topic switch: no stored digest applies, so it fetches as on origin/main.
    rerender(
      <CategorySummary topic="Technology" clusters={[cluster()]} isSummaryOpen onClose={() => {}} />
    )
    expect(await screen.findByText('Topic lede from the API.')).toBeTruthy()
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('still generates live when no digest is stored', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({ summary: JSON.stringify({ lede: 'Live lede.', takeaways: [] }) }),
    })
    renderWithQuery(<CategorySummary clusters={[cluster()]} isSummaryOpen onClose={() => {}} />)
    expect(await screen.findByText('Live lede.')).toBeTruthy()
    expect(mockFetch).toHaveBeenCalledWith('/api/summarize', expect.anything())
    expect(screen.getAllByText(/articles? analyzed/).length).toBeGreaterThan(0)
  })
})
