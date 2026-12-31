/**
 * @jest-environment jsdom
 */
import React from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import QueryProvider from '@/components/QueryProvider'
import type { FrontPage, FrontPageStory } from '@/lib/homepage/frontPage'
import FrontPageClient from '../FrontPageClient'

const mockFetch = jest.fn()

function story(n: number, topic: string, extra: Partial<FrontPageStory> = {}): FrontPageStory {
  return {
    id: `st-${n}`,
    title: `Headline ${n}`,
    short: `Short ${n}.`,
    summary: `Full summary ${n}.`,
    topic,
    updatedAt: '2026-12-30T10:00:00.000Z',
    outletCount: 2,
    reports: [
      { title: `Reuters report ${n}`, url: `https://example.com/${n}/r`, outlet: 'Reuters', at: '2026-12-30T10:00:00.000Z' },
      { title: `BBC report ${n}`, url: `https://example.com/${n}/b`, outlet: 'BBC', at: '2026-12-30T09:00:00.000Z' },
    ],
    images: [],
    relatedIds: [],
    ...extra,
  }
}

function page(stories: FrontPageStory[], extra: Partial<FrontPage> = {}): FrontPage {
  const names = [...new Set(stories.map((s) => s.topic))]
  return {
    stories,
    topics: names.map((name) => ({
      name,
      storyIds: stories.filter((s) => s.topic === name).map((s) => s.id),
    })),
    reportCount: stories.length * 2,
    outletCount: 2,
    lastUpdated: '2026-12-30T11:00:00.000Z',
    generatedAt: Date.now(),
    ...extra,
  }
}

const show = (initial?: FrontPage) =>
  render(
    <QueryProvider>
      <FrontPageClient initial={initial} />
    </QueryProvider>
  )

const storyLink = (n: number) => screen.getByRole('link', { name: `Headline ${n}` })
/** A top story is on screen twice: in the row to choose from, and as the chosen one. */
const onScreen = (title: string) => screen.queryAllByText(title).length > 0

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => ({
  ok: status < 400,
  status,
  headers: { get: (name: string) => headers[name] ?? null },
  json: async () => body,
})

const setScroll = (y: number) =>
  Object.defineProperty(window, 'scrollY', { value: y, configurable: true })

const HOUR = 3_600_000

beforeAll(() => {
  // jsdom has no dialog methods
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute('open', '')
  }
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute('open')
  }
  window.scrollTo = jest.fn() as unknown as typeof window.scrollTo
})

beforeEach(() => {
  mockFetch.mockReset()
  global.fetch = mockFetch as unknown as typeof fetch
  window.history.replaceState(null, '', '/')
  setScroll(0)
})

const stories = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => story(n, n % 2 ? 'World' : 'Technology'))

describe('FrontPageClient', () => {
  it('shows every story and says what the site is, without any request', async () => {
    show(page(stories, { digest: { lede: 'The day.', takeaways: [] } }))
    for (const { title } of stories) expect(screen.getAllByText(title).length).toBeGreaterThan(0)
    expect(screen.getByRole('heading', { level: 1, name: 'Same story, different headlines' })).toBeTruthy()
    expect(screen.getByText(/We group 16 reports from 2 outlets into 8 stories/)).toBeTruthy()
    expect(screen.getByText('The day.')).toBeTruthy()
    await act(async () => {})
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('opens a story from what it already has, and closes back to the same address', async () => {
    show(page(stories))
    fireEvent.click(storyLink(6))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Full summary 6.')).toBeTruthy()
    expect(within(dialog).getByRole('link', { name: /Reuters report 6/ })).toBeTruthy()
    expect(window.location.search).toBe('?story=st-6')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(window.location.search).toBe('')
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('leaves a modified click to the browser', () => {
    show(page(stories))
    fireEvent.click(storyLink(6), { ctrlKey: true })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('opens a linked story, and says so when it has left the page', async () => {
    window.history.replaceState(null, '', '/?story=st-2')
    const view = show(page(stories))
    expect(within(await screen.findByRole('dialog')).getByText('Full summary 2.')).toBeTruthy()
    view.unmount()

    mockFetch.mockResolvedValue(json(page(stories)))
    window.history.replaceState(null, '', '/?story=st-gone')
    show(page(stories))
    expect(await screen.findByText(/no longer on the front page/)).toBeTruthy()
    expect(screen.queryByRole('dialog')).toBeNull()

    // Opening another story from here adds its own history entry to go back to
    const push = jest.spyOn(window.history, 'pushState')
    fireEvent.click(storyLink(6))
    expect(push).toHaveBeenCalledTimes(1)
    push.mockRestore()
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(window.location.search).toBe(''))
  })

  it('goes back once however many times Close is pressed', async () => {
    const back = jest.spyOn(window.history, 'back')
    show(page(stories))
    fireEvent.click(storyLink(6))
    const close = within(await screen.findByRole('dialog')).getByRole('button', { name: 'Close' })
    fireEvent.click(close)
    fireEvent.click(close)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(back).toHaveBeenCalledTimes(1)
    back.mockRestore()
  })

  it('moves focus to the headline when a related story replaces the open one', async () => {
    show(page([story(1, 'World', { relatedIds: ['st-2'] }), story(2, 'World')]))
    fireEvent.click(storyLink(1))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: /Headline 2/ }))
    await waitFor(() => expect(document.activeElement?.textContent).toBe('Headline 2'))
  })

  it.each([
    ['World News', 'World'],
    ['technology', 'Technology'],
  ])('maps ?topic=%s to %s and shows only its stories', async (raw, topic) => {
    window.history.replaceState(null, '', `/?topic=${encodeURIComponent(raw)}`)
    show(page(stories))
    const link = await screen.findByRole('link', { name: topic, current: 'page' })
    expect(link).toBeTruthy()
    for (const s of stories) expect(onScreen(s.title)).toBe(s.topic === topic)
  })

  it('shows the whole page for an unknown topic', () => {
    window.history.replaceState(null, '', '/?topic=Nonsense')
    show(page(stories))
    expect(onScreen('Headline 1')).toBe(true)
    expect(onScreen('Headline 2')).toBe(true)
  })
})

describe('views', () => {
  const wide = (matches: boolean) => {
    window.matchMedia = (() => ({
      matches,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia
  }

  it('compares another story when one is chosen, without opening it', () => {
    show(page(stories))
    fireEvent.click(screen.getByRole('button', { name: 'Headline 3' }))
    expect(storyLink(3)).toBeTruthy()
    expect(screen.getByRole('link', { name: /Reuters report 3/ }).getAttribute('href')).toBe(
      'https://example.com/3/r'
    )
    expect(window.location.search).toBe('')
  })

  it('switches the look and keeps the topic and the stories', () => {
    wide(true)
    window.history.replaceState(null, '', '/?topic=World')
    show(page(stories))
    fireEvent.click(screen.getByRole('button', { name: 'Bubbles' }))
    expect(window.location.search).toBe('?topic=World&view=bubbles')
    const bubbles = within(screen.getByRole('list', { name: /most covered first/ }))
    expect(bubbles.getAllByRole('button')).toHaveLength(4)
    // The way out of the view and into a new tab stays in it
    expect(screen.getByRole('link', { name: 'Technology' }).getAttribute('href')).toBe(
      '/?topic=Technology&view=bubbles'
    )
    fireEvent.click(screen.getByRole('button', { name: 'Headlines' }))
    expect(window.location.search).toBe('?topic=World')
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('shows a pressed bubble beside the others on a wide screen, and opens it on a phone', async () => {
    window.history.replaceState(null, '', '/?view=bubbles')
    wide(true)
    const view = show(page(stories))
    // A click without a pointer, as from the keyboard, takes focus along
    fireEvent.click(screen.getByRole('button', { name: /^Headline 3/ }))
    expect(screen.getByRole('complementary').textContent).toContain('Short 3.')
    expect(document.activeElement?.textContent).toBe('Headline 3')
    fireEvent.click(screen.getByRole('button', { name: 'Back to the bubbles' }))
    expect(document.activeElement?.textContent).toContain('Headline 3, 2 outlets')
    expect(screen.queryByRole('dialog')).toBeNull()
    view.unmount()

    wide(false)
    show(page(stories))
    fireEvent.click(screen.getByRole('link', { name: /^Headline 3/ }))
    expect(within(await screen.findByRole('dialog')).getByText('Full summary 3.')).toBeTruthy()
    expect(window.location.search).toBe('?view=bubbles&story=st-3')
  })

  it('shows the default look for a view that does not exist', () => {
    window.history.replaceState(null, '', '/?view=nonsense')
    show(page(stories))
    expect(screen.getByRole('button', { name: 'Headlines' }).getAttribute('aria-pressed')).toBe('true')
  })
})

describe('refreshing', () => {
  const old = () => page(stories, { generatedAt: Date.now() - 3 * HOUR })
  const newer = () => page([story(99, 'World'), ...stories], { lastUpdated: '2026-12-30T17:00:00.000Z' })

  it('swaps in newer stories for a reader at the top of an old page', async () => {
    mockFetch.mockResolvedValue(json(newer()))
    show(old())
    expect(onScreen('Headline 1')).toBe(true)
    await waitFor(() => expect(onScreen('Headline 99')).toBe(true))
    expect(screen.queryByRole('button', { name: 'Show new stories' })).toBeNull()
  })

  it('offers them instead to a reader who has scrolled', async () => {
    setScroll(2000)
    mockFetch.mockResolvedValue(json(newer()))
    show(old())
    const button = await screen.findByRole('button', { name: 'Show new stories' })
    expect(onScreen('Headline 99')).toBe(false)
    fireEvent.click(button)
    expect(onScreen('Headline 99')).toBe(true)
  })

  it('offers them instead to a reader who has chosen a story to compare', async () => {
    mockFetch.mockResolvedValue(json(newer()))
    show(old())
    fireEvent.click(screen.getByRole('button', { name: 'Headline 3' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Show new stories' }))
    expect(onScreen('Headline 99')).toBe(true)
  })

  it('opens a linked story that only the newer copy has', async () => {
    window.history.replaceState(null, '', '/?story=st-99')
    mockFetch.mockResolvedValue(json(newer()))
    show(page(stories))
    expect(within(await screen.findByRole('dialog')).getByText('Full summary 99.')).toBeTruthy()
    expect(screen.queryByText(/no longer on the front page/)).toBeNull()
  })

  it('fills in summaries written after the stories, without asking', async () => {
    setScroll(2000)
    const bare = old()
    bare.stories = bare.stories.map((s) => ({ ...s, short: '' }))
    mockFetch.mockResolvedValue(json(page(stories)))
    show(bare)
    expect(screen.queryByText('Short 1.')).toBeNull()
    expect(await screen.findByText('Short 1.')).toBeTruthy()
  })

  it('never goes back to an older copy', async () => {
    mockFetch.mockResolvedValue(json({ ...newer(), lastUpdated: '2026-12-29T00:00:00.000Z' }))
    show(old())
    await waitFor(() => expect(mockFetch).toHaveBeenCalled())
    await act(async () => {})
    expect(onScreen('Headline 99')).toBe(false)
    expect(screen.queryByRole('button', { name: 'Show new stories' })).toBeNull()
  })

  it('keeps the old page when the refresh fails', async () => {
    mockFetch.mockResolvedValue(json({}, 404))
    show(old())
    await waitFor(() => expect(mockFetch).toHaveBeenCalled())
    expect(onScreen('Headline 1')).toBe(true)
    expect(screen.queryByText(/could not be loaded/)).toBeNull()
  })
})

describe('with nothing prebuilt', () => {
  it('says the news is not ready after a 503, then shows it', async () => {
    let release: () => void = () => {}
    const second = new Promise<void>((resolve) => {
      release = resolve
    })
    mockFetch
      .mockResolvedValueOnce(json({}, 503, { 'Retry-After': '0' }))
      .mockImplementationOnce(() => second.then(() => json(page(stories))))
    show()
    expect(await screen.findByText(/not ready yet/)).toBeTruthy()
    release()
    await waitFor(() => expect(onScreen('Headline 1')).toBe(true))
    expect(screen.queryByText(/not ready yet/)).toBeNull()
  })

  it('offers a retry when loading fails for good', async () => {
    mockFetch.mockResolvedValue(json({}, 410))
    show()
    expect(await screen.findByRole('button', { name: 'Try again' })).toBeTruthy()
  })
})
