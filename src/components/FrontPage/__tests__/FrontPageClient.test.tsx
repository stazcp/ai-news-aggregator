/**
 * @jest-environment jsdom
 */
import React from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import QueryProvider from '@/components/QueryProvider'
import type { FrontPage, FrontPageStory } from '@/lib/homepage/frontPage'
import { THEME_KEY, THEME_SCRIPT } from '@/lib/themes'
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
      {
        title: `Reuters report ${n}`,
        url: `https://example.com/${n}/r`,
        outlet: 'Reuters',
        at: '2026-12-30T10:00:00.000Z',
      },
      {
        title: `BBC report ${n}`,
        url: `https://example.com/${n}/b`,
        outlet: 'BBC',
        at: '2026-12-30T09:00:00.000Z',
      },
    ],
    images: [],
    sides: [{ report: 0 }, { report: 1 }],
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

// A tile's name starts with the headline, or with the outlets when it has a picture
const storyLink = (n: number) => screen.getByRole('link', { name: new RegExp(`Headline ${n}\\b`) })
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
    expect(screen.getByRole('heading', { level: 1, name: 'The day in photos.' })).toBeTruthy()
    expect(screen.getByText(/Open one to see how 2 outlets tell it/)).toBeTruthy()
    expect(screen.getByText('The day.')).toBeTruthy()
    await act(async () => {})
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('opens a story from what it already has, and closes back to the same address', async () => {
    show(page(stories))
    fireEvent.click(storyLink(6))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Full summary 6.')).toBeTruthy()
    expect(within(dialog).getAllByRole('link', { name: /Reuters report 6/ })).toHaveLength(2)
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
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Close' })
    )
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

/** jsdom has no layout: give the swipe area a width and put it at a story. */
function swipeTo(index: number) {
  const rail = screen.getAllByRole('list').find((el) => el.className.includes('snap-x'))!
  Object.defineProperty(rail, 'clientWidth', { value: 400, configurable: true })
  rail.scrollLeft = index * 400
  rail.scrollTo = (({ left }: ScrollToOptions) => {
    rail.scrollLeft = left!
  }) as typeof rail.scrollTo
  fireEvent.scroll(rail)
  return rail
}
const allOutlets = () => screen.getByRole('link', { name: 'Summary and all 2 outlets' })

describe('top stories', () => {
  it('compares the story that was swiped to, without opening it', () => {
    show(page(stories))
    expect(screen.getByRole('link', { name: /Reuters report 1/ })).toBeTruthy()
    swipeTo(2)
    expect(screen.getByRole('link', { name: /Reuters report 3/ }).getAttribute('href')).toBe(
      'https://example.com/3/r'
    )
    expect(allOutlets().getAttribute('href')).toBe('/?story=st-3')
    expect(window.location.search).toBe('')
  })

  it('leaves the comparison out when every outlet says the same', () => {
    show(page([story(1, 'World', { sides: [] }), story(2, 'World')]))
    expect(screen.queryByText('Same story, two headlines')).toBeNull()
    expect(allOutlets()).toBeTruthy()
  })

  it('opens the page for an old link to a view that is gone', () => {
    window.history.replaceState(null, '', '/?view=bubbles&topic=World')
    show(page(stories))
    expect(onScreen('Headline 1')).toBe(true)
    expect(onScreen('Headline 2')).toBe(false)
  })
})

describe('pictures', () => {
  const pictures = () =>
    [...document.querySelectorAll('main img')].map((i) => i.getAttribute('src'))
  const url = (name: string) => `https://img.example.com/${name}.jpg`
  const has = (name: string) => pictures().some((src) => src?.includes(name))

  it('tries the next picture when one fails, then tells the story in words', () => {
    show(page([story(1, 'World', { images: [{ url: url('first') }, { url: url('second') }] })]))
    const fail = () => fireEvent.error(document.querySelector('main img')!)
    expect(has('first')).toBe(true)
    fail()
    expect(has('first')).toBe(false)
    expect(has('second')).toBe(true)
    fail()
    expect(pictures()).toEqual([])
    // Two outlets' headlines fill the frame
    expect(screen.getAllByText('Reuters report 1').length).toBeGreaterThan(0)
  })

  it('shows outlets with their own pictures only as a pair', () => {
    const sides = [
      { report: 0, image: url('r') },
      { report: 1, image: url('b') },
    ]
    show(page([story(1, 'World', { sides })]))
    expect(pictures()).toHaveLength(2)
    fireEvent.error(document.querySelector('main img')!)
    expect(pictures()).toEqual([])
  })
})

describe('themes', () => {
  afterEach(() => {
    delete document.documentElement.dataset.theme
    localStorage.clear()
  })

  it('starts with Radar, and remembers another', () => {
    show(page(stories))
    const button = (name: string) => screen.getByRole('button', { name })
    expect(button('Radar').getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(button('Terrain'))
    expect(button('Terrain').getAttribute('aria-pressed')).toBe('true')
    expect(button('Radar').getAttribute('aria-pressed')).toBe('false')

    delete document.documentElement.dataset.theme
    new Function(THEME_SCRIPT)()
    expect(document.documentElement.dataset.theme).toBe('terrain')
  })

  it('ignores a stored theme that does not exist', () => {
    localStorage.setItem(THEME_KEY, 'neon')
    new Function(THEME_SCRIPT)()
    expect(document.documentElement.dataset.theme).toBeUndefined()
  })
})

describe('refreshing', () => {
  const old = () => page(stories, { generatedAt: Date.now() - 3 * HOUR })
  const newer = () =>
    page([story(99, 'World'), ...stories], { lastUpdated: '2026-12-30T17:00:00.000Z' })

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

  it('offers them instead to a reader who has swiped to another story', async () => {
    mockFetch.mockResolvedValue(json(newer()))
    show(old())
    swipeTo(2)
    fireEvent.click(await screen.findByRole('button', { name: 'Show new stories' }))
    expect(onScreen('Headline 99')).toBe(true)
  })

  it('brings the swipe area back to the first story, also when the same ones are on top', async () => {
    mockFetch.mockResolvedValue(json(page(stories, { lastUpdated: '2026-12-30T17:00:00.000Z' })))
    show(page([...stories, story(9, 'World')], { generatedAt: Date.now() - 3 * HOUR }))
    const rail = swipeTo(2)
    fireEvent.click(await screen.findByRole('button', { name: 'Show new stories' }))
    expect(rail.scrollLeft).toBe(0)
    expect(allOutlets().getAttribute('href')).toBe('/?story=st-1')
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
    bare.stories = bare.stories.map((s) => ({ ...s, short: '', sides: [] }))
    mockFetch.mockResolvedValue(json(page(stories.map((s) => ({ ...s, sides: [] })))))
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
