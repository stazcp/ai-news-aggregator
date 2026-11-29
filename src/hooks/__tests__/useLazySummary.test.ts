/**
 * @jest-environment jsdom
 */
import { ReactNode, createElement } from 'react'
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider, focusManager, onlineManager } from '@tanstack/react-query'
import { SummaryRequestError, shouldAutoRetrySummary, useLazySummary } from '../useLazySummary'
import CategorySummary from '@/components/Summary/CategorySummary'
import ClusterSummary from '@/components/Summary/ClusterSummary'
import type { StoryCluster } from '@/types'

jest.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
}))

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
})

function reply(status: number, body: unknown = {}, retryAfter?: string) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(retryAfter ? { 'Retry-After': retryAfter } : {}),
    json: () => Promise.resolve(body),
  }
}

function cluster(overrides: Partial<StoryCluster> = {}): StoryCluster {
  return {
    id: 'st-1',
    clusterTitle: 'Chip export rules tighten',
    articleIds: ['a1', 'a2'],
    articles: ['a1', 'a2'].map((id) => ({
      id,
      title: `Headline ${id}`,
      url: `https://example.com/${id}`,
      urlToImage: '',
      publishedAt: '2026-11-28T10:00:00.000Z',
      source: { name: 'Reuters', url: '' },
      category: 'Technology',
    })),
    ...overrides,
  }
}

function setup() {
  const client = new QueryClient()
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children)
  return { client, wrapper }
}

const sentBody = (call = 0) => JSON.parse(mockFetch.mock.calls[call][1].body)

describe('useLazySummary', () => {
  it('sends only the cluster id and member count', async () => {
    mockFetch.mockResolvedValue(reply(200, { summary: 'LIVE' }))
    const { wrapper } = setup()
    const { result } = renderHook(
      () => useLazySummary({ cluster: cluster(), variant: 'cluster', eager: true }),
      { wrapper }
    )
    await waitFor(() => expect(result.current.summary).toBe('LIVE'))
    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(sentBody()).toEqual({ kind: 'cluster', id: 'st-1', n: 2 })
  })

  it('never fetches for a cluster without an id', async () => {
    const { wrapper } = setup()
    renderHook(
      () => useLazySummary({ cluster: cluster({ id: undefined }), variant: 'cluster', eager: true }),
      { wrapper }
    )
    await new Promise((r) => setTimeout(r, 20))
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('never fetches the article purpose', async () => {
    const { wrapper } = setup()
    renderHook(
      () =>
        useLazySummary({ articleId: 'a1', content: 'x'.repeat(200), variant: 'article', eager: true }),
      { wrapper }
    )
    await new Promise((r) => setTimeout(r, 20))
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('sends topic and id for a category', async () => {
    mockFetch.mockResolvedValue(reply(200, { summary: 'LIVE' }))
    const { wrapper } = setup()
    const { result } = renderHook(
      () =>
        useLazySummary({
          articleId: 'category-abc12',
          content: 'x'.repeat(100),
          variant: 'article',
          purpose: 'category',
          mode: 'manual',
          topic: 'Technology',
        }),
      { wrapper }
    )
    act(() => result.current.requestSummary())
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1))
    expect(sentBody()).toEqual({ kind: 'category', topic: 'Technology', id: 'category-abc12' })
  })

  it.each([400, 404, 429, 503])('treats %i as a quiet error with no auto-retry', async (status) => {
    mockFetch.mockResolvedValue(reply(status, { error: 'x' }, status >= 429 ? '30' : undefined))
    const { wrapper } = setup()
    const { result } = renderHook(
      () => useLazySummary({ cluster: cluster(), variant: 'cluster', eager: true }),
      { wrapper }
    )
    await waitFor(() => expect(result.current.error).not.toBeNull())
    expect(result.current.isQuietError).toBe(true)
    expect(result.current.summary).toBe('')
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('treats 502 as a failed generation', async () => {
    mockFetch.mockResolvedValue(reply(502, { error: 'Summary unavailable' }))
    const { wrapper } = setup()
    const { result } = renderHook(
      () => useLazySummary({ cluster: cluster(), variant: 'cluster', eager: true }),
      { wrapper }
    )
    await waitFor(() => expect(result.current.error).not.toBeNull())
    expect(result.current.isQuietError).toBe(false)
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('retries once automatically when Retry-After is at most 5s', async () => {
    mockFetch
      .mockResolvedValueOnce(reply(429, {}, '1'))
      .mockResolvedValueOnce(reply(200, { summary: 'AFTER RETRY' }))
    const { wrapper } = setup()
    const { result } = renderHook(
      () => useLazySummary({ cluster: cluster(), variant: 'cluster', eager: true }),
      { wrapper }
    )
    await waitFor(() => expect(result.current.summary).toBe('AFTER RETRY'), { timeout: 3000 })
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('retries at most once', async () => {
    mockFetch.mockResolvedValue(reply(429, {}, '1'))
    const { wrapper } = setup()
    const { result } = renderHook(
      () => useLazySummary({ cluster: cluster(), variant: 'cluster', eager: true }),
      { wrapper }
    )
    await waitFor(() => expect(result.current.error).not.toBeNull(), { timeout: 3000 })
    await new Promise((r) => setTimeout(r, 50))
    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(result.current.isQuietError).toBe(true)
  })

  it('refetches after a quiet error when remounted', async () => {
    mockFetch.mockResolvedValueOnce(reply(404)).mockResolvedValueOnce(reply(200, { summary: 'LIVE' }))
    const { wrapper } = setup()
    const first = renderHook(
      () => useLazySummary({ cluster: cluster(), variant: 'cluster', eager: true }),
      { wrapper }
    )
    await waitFor(() => expect(first.result.current.error).not.toBeNull())
    first.unmount()

    const second = renderHook(
      () => useLazySummary({ cluster: cluster(), variant: 'cluster', eager: true }),
      { wrapper }
    )
    await waitFor(() => expect(second.result.current.summary).toBe('LIVE'))
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('shows the summary, not the error, after a later success', async () => {
    mockFetch.mockResolvedValueOnce(reply(502)).mockResolvedValueOnce(reply(200, { summary: 'LIVE' }))
    const { wrapper } = setup()
    const { result } = renderHook(
      () => useLazySummary({ cluster: cluster(), variant: 'cluster', eager: true }),
      { wrapper }
    )
    await waitFor(() => expect(result.current.error).not.toBeNull())
    act(() => result.current.handleRetry())
    await waitFor(() => expect(result.current.summary).toBe('LIVE'))
    expect(result.current.error).toBeNull()
    expect(result.current.isQuietError).toBe(false)
  })

  it('does not refetch an errored query on window focus or reconnect', async () => {
    mockFetch.mockResolvedValue(reply(404))
    const { wrapper } = setup()
    const { result } = renderHook(
      () => useLazySummary({ cluster: cluster(), variant: 'cluster', eager: true }),
      { wrapper }
    )
    await waitFor(() => expect(result.current.error).not.toBeNull())
    act(() => {
      focusManager.setFocused(false)
      focusManager.setFocused(true)
      onlineManager.setOnline(false)
      onlineManager.setOnline(true)
    })
    await new Promise((r) => setTimeout(r, 30))
    expect(mockFetch).toHaveBeenCalledTimes(1)
    focusManager.setFocused(undefined)
  })

  const storedA = 'Stored summary A. '.repeat(10).trim()
  const storedB = 'Stored summary B. '.repeat(10).trim()

  it('a stored summary wins over a cached error on the same mount', async () => {
    mockFetch.mockResolvedValue(reply(502))
    const { wrapper } = setup()
    const { result, rerender } = renderHook(
      ({ c }: { c: StoryCluster }) => useLazySummary({ cluster: c, variant: 'cluster', eager: true }),
      { wrapper, initialProps: { c: cluster() } }
    )
    await waitFor(() => expect(result.current.error).not.toBeNull())
    rerender({ c: cluster({ summary: storedA }) })
    await waitFor(() => expect(result.current.summary).toBe(storedA))
    expect(result.current.error).toBeNull()
    expect(result.current.isQuietError).toBe(false)
  })

  it('a stored summary wins over a cached error after a remount', async () => {
    mockFetch.mockResolvedValue(reply(404))
    const { wrapper } = setup()
    const first = renderHook(
      () => useLazySummary({ cluster: cluster(), variant: 'cluster', eager: true }),
      { wrapper }
    )
    await waitFor(() => expect(first.result.current.error).not.toBeNull())
    first.unmount()
    const second = renderHook(
      () => useLazySummary({ cluster: cluster({ summary: storedA }), variant: 'cluster', eager: true }),
      { wrapper }
    )
    expect(second.result.current.summary).toBe(storedA)
    expect(second.result.current.error).toBeNull()
    await new Promise((r) => setTimeout(r, 20))
    expect(second.result.current.error).toBeNull()
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('id-less clusters do not share data with each other', async () => {
    const { wrapper } = setup()
    const a = cluster({ id: undefined, clusterTitle: 'A', articleIds: ['x1'], summary: storedA })
    const b = cluster({ id: undefined, clusterTitle: 'B', articleIds: ['y1'], summary: storedB })
    const first = renderHook(() => useLazySummary({ cluster: a, variant: 'cluster', eager: true }), {
      wrapper,
    })
    const second = renderHook(
      () => useLazySummary({ cluster: b, variant: 'cluster', eager: true }),
      { wrapper }
    )
    await new Promise((r) => setTimeout(r, 20))
    expect(first.result.current.summary).toBe(storedA)
    expect(second.result.current.summary).toBe(storedB)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('shouldAutoRetrySummary allows one retry for short quiet waits only', () => {
    expect(shouldAutoRetrySummary(0, new SummaryRequestError(429, 5))).toBe(true)
    expect(shouldAutoRetrySummary(1, new SummaryRequestError(429, 1))).toBe(false)
    expect(shouldAutoRetrySummary(0, new SummaryRequestError(429, 6))).toBe(false)
    expect(shouldAutoRetrySummary(0, new SummaryRequestError(503, null))).toBe(false)
    expect(shouldAutoRetrySummary(0, new SummaryRequestError(502, 1))).toBe(false)
    expect(shouldAutoRetrySummary(0, new Error('x'))).toBe(false)
  })
})

describe('summary components on a quiet error', () => {
  function renderUi(ui: React.ReactElement) {
    const client = new QueryClient()
    return render(createElement(QueryClientProvider, { client }, ui))
  }

  it('cluster card shows the headlines and a Retry button', async () => {
    mockFetch.mockResolvedValue(reply(503, {}, '30'))
    renderUi(createElement(ClusterSummary, { cluster: cluster(), eager: true }))
    expect(await screen.findByText('Headline a1 • Headline a2')).toBeTruthy()
    expect(screen.getByRole('button', { name: /retry summary/i })).toBeTruthy()
  })

  it('category panel shows no failure badge but keeps Retry', async () => {
    mockFetch.mockResolvedValue(reply(429, {}, '30'))
    renderUi(
      createElement(CategorySummary, {
        topic: 'Technology',
        clusters: [cluster()],
        isSummaryOpen: true,
        onClose: () => {},
      })
    )
    expect(await screen.findByText(/isn.t available right now/)).toBeTruthy()
    expect(screen.queryByText('Summary failed')).toBeNull()
    expect(screen.getByRole('button', { name: /retry summary/i })).toBeTruthy()
  })

  it('category panel keeps Retry when the clusters array is replaced while in error', async () => {
    mockFetch.mockResolvedValue(reply(502))
    const client = new QueryClient()
    const ui = (clusters: StoryCluster[]) =>
      createElement(
        QueryClientProvider,
        { client },
        createElement(CategorySummary, {
          topic: 'Technology',
          clusters,
          isSummaryOpen: true,
          onClose: () => {},
        })
      )
    const view = render(ui([cluster()]))
    expect(await screen.findByText('Summary failed')).toBeTruthy()
    view.rerender(ui([cluster()]))
    await new Promise((r) => setTimeout(r, 30))
    expect(screen.getByRole('button', { name: /retry summary/i })).toBeTruthy()
    expect(mockFetch).toHaveBeenCalledTimes(1)

    mockFetch.mockResolvedValue(
      reply(200, { summary: JSON.stringify({ lede: 'Recovered lede.', takeaways: [] }) })
    )
    fireEvent.click(screen.getByRole('button', { name: /retry summary/i }))
    expect(await screen.findByText('Recovered lede.')).toBeTruthy()
    expect(screen.queryByText('Summary failed')).toBeNull()
  })

  it('category panel sends the canonical topic for a lower-case URL topic', async () => {
    mockFetch.mockResolvedValue(reply(200, { summary: 'LIVE' }))
    renderUi(
      createElement(CategorySummary, {
        topic: 'technology',
        clusters: [cluster()],
        isSummaryOpen: true,
        onClose: () => {},
      })
    )
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1))
    expect(sentBody().topic).toBe('Technology')
  })

  it('category panel shows the failure badge for a failed generation', async () => {
    mockFetch.mockResolvedValue(reply(502))
    renderUi(
      createElement(CategorySummary, {
        topic: 'Technology',
        clusters: [cluster()],
        isSummaryOpen: true,
        onClose: () => {},
      })
    )
    expect(await screen.findByText('Summary failed')).toBeTruthy()
    expect(screen.getByRole('button', { name: /retry summary/i })).toBeTruthy()
  })
})
