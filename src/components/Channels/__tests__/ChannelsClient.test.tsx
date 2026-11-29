/**
 * @jest-environment jsdom
 */
import React from 'react'
import { render, screen, waitFor, fireEvent } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import ChannelsClient, { authErrorMessage } from '../ChannelsClient'
import { YouTubeChannel } from '../../../types'

// next/link renders a plain anchor in tests, but next/navigation is unused here.

// Mock fetch globally
global.fetch = jest.fn()
const mockFetch = fetch as jest.MockedFunction<typeof fetch>

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  } as Response
}

const SUBSCRIPTIONS: YouTubeChannel[] = [
  { id: 'UC1', title: 'Two Minute Papers', thumbnail: 'https://yt3.ggpht.com/a.jpg' },
  { id: 'UC2', title: 'Fireship' },
  { id: 'UC3', title: 'Veritasium' },
]

const STORED_SELECTION: YouTubeChannel[] = [
  { id: 'UC2', title: 'Fireship' },
  { id: 'UC9', title: 'Deleted Channel' },
]

function mockApi({
  subscriptionsStatus = 200,
  subscriptions = SUBSCRIPTIONS,
  selection = [] as YouTubeChannel[],
  selectionStatus = 200,
  onPut = jest.fn(),
  subscriptionsBody = { error: 'nope' } as Record<string, unknown>,
  putStatus = 200,
  putBody = null as Record<string, unknown> | null,
} = {}) {
  mockFetch.mockImplementation(async (input, init) => {
    const url = String(input)
    if (url.includes('/api/youtube/subscriptions')) {
      if (subscriptionsStatus !== 200) {
        return jsonResponse(subscriptionsBody, subscriptionsStatus)
      }
      return jsonResponse({ channels: subscriptions })
    }
    if (url.includes('/api/youtube/channels')) {
      if (init?.method === 'PUT') {
        const body = JSON.parse(String(init.body))
        onPut(body)
        if (putStatus !== 200) return jsonResponse(putBody ?? {}, putStatus)
        return jsonResponse({ channels: body.channels })
      }
      if (selectionStatus !== 200) {
        return jsonResponse({ error: 'store unavailable' }, selectionStatus)
      }
      return jsonResponse({ channels: selection })
    }
    throw new Error(`Unexpected fetch: ${url}`)
  })
  return onPut
}

function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  })
  return render(
    <QueryClientProvider client={queryClient}>
      <ChannelsClient />
    </QueryClientProvider>
  )
}

describe('ChannelsClient', () => {
  beforeEach(() => {
    jest.resetAllMocks()
    jest.spyOn(console, 'log').mockImplementation(() => {})
    jest.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('shows a Connect YouTube button when not connected (401)', async () => {
    mockApi({ subscriptionsStatus: 401 })
    renderPage()

    const link = await screen.findByRole('link', { name: 'Connect YouTube' })
    expect(link.getAttribute('href')).toBe('/api/youtube/auth')
  })

  it('shows env setup instructions when OAuth is not configured (503)', async () => {
    mockApi({ subscriptionsStatus: 503 })
    renderPage()

    await screen.findByText('Google OAuth is not configured')
    const hint = screen.getByText(/GOOGLE_CLIENT_ID/).textContent
    expect(hint).toContain('GOOGLE_CLIENT_SECRET')
    // Redirect URI is built from the current origin, never a hard-coded localhost
    expect(hint).toContain(`GOOGLE_REDIRECT_URI=${window.location.origin}/api/youtube/callback`)
    expect(hint).toContain('YOUTUBE_OWNER_EMAILS=')
  })

  it('shows a Retry card, not the picker, when the stored selection fails to load (5xx)', async () => {
    mockApi({ selectionStatus: 500 })
    renderPage()

    await screen.findByText('Unable to load your saved selection')
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
    // The picker must not render: an empty selection here could be saved over the real one
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0)
  })

  it('renders subscriptions pre-checked from the stored selection', async () => {
    mockApi({ selection: STORED_SELECTION })
    renderPage()

    await screen.findByText('Two Minute Papers')

    const unchecked = screen.getByRole('checkbox', { name: 'Two Minute Papers' })
    const checked = screen.getByRole('checkbox', { name: 'Fireship' })
    expect((unchecked as HTMLInputElement).checked).toBe(false)
    expect((checked as HTMLInputElement).checked).toBe(true)
  })

  it('still lists previously-selected channels missing from live subscriptions, flagged', async () => {
    mockApi({ selection: STORED_SELECTION })
    renderPage()

    await screen.findByText('Deleted Channel')
    expect(screen.getByText('unsubscribed?')).toBeTruthy()
    const orphan = screen.getByRole('checkbox', { name: 'Deleted Channel' })
    expect((orphan as HTMLInputElement).checked).toBe(true)
  })

  it('filters the list via search', async () => {
    mockApi()
    renderPage()

    await screen.findByText('Fireship')
    fireEvent.change(screen.getByLabelText('Search channels'), { target: { value: 'verit' } })

    expect(screen.queryByText('Fireship')).toBeNull()
    expect(screen.getByText('Veritasium')).toBeTruthy()
  })

  it('saves toggled selection via PUT and shows the count', async () => {
    const onPut = mockApi({ selection: STORED_SELECTION })
    renderPage()

    await screen.findByText('Two Minute Papers')

    // Add UC1, remove orphaned UC9 -> selection becomes UC2 + UC1
    fireEvent.click(screen.getByRole('checkbox', { name: 'Two Minute Papers' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Deleted Channel' }))
    expect(screen.getByText('2 selected')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Save selection' }))

    await screen.findByText('Saved')
    expect(onPut).toHaveBeenCalledTimes(1)
    const sentIds = onPut.mock.calls[0][0].channels.map((c: YouTubeChannel) => c.id).sort()
    expect(sentIds).toEqual(['UC1', 'UC2'])
  })

  it('select all and clear update the selection', async () => {
    mockApi()
    renderPage()

    await screen.findByText('Fireship')

    fireEvent.click(screen.getByRole('button', { name: 'Select all' }))
    expect(screen.getByText('3 selected')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    expect(screen.getByText('0 selected')).toBeTruthy()
  })

  describe('sign-in and owner refusals', () => {
    afterEach(() => {
      window.history.replaceState(null, '', '/')
    })

    it('shows the signed-in address and a reconnect link when not the owner (403)', async () => {
      mockApi({
        subscriptionsStatus: 403,
        subscriptionsBody: {
          error: 'Only the configured owner can change the channel list.',
          reason: 'not_owner',
          signedInAs: 'brand-123@pages.plusgoogle.com',
        },
      })
      renderPage()

      await screen.findByText(
        /Signed in as brand-123@pages\.plusgoogle\.com; this account cannot edit the list\./
      )
      const link = screen.getByRole('link', { name: 'Reconnect with Google' })
      expect(link.getAttribute('href')).toBe('/api/youtube/auth')
    })

    it('shows the server message and a reconnect link for other 403 reasons', async () => {
      mockApi({
        subscriptionsStatus: 403,
        subscriptionsBody: {
          error: 'Your Google account email is not verified, so it cannot change the channel list.',
          reason: 'email_unverified',
        },
      })
      renderPage()

      await screen.findByText(/email is not verified/)
      // Another (verified) account may pass
      expect(screen.getByRole('link', { name: 'Reconnect with Google' })).toBeTruthy()
    })

    it.each([
      ['email_missing', true],
      ['no_owner_configured', false],
      ['owner_list_invalid', false],
    ])('reconnect link for a 403 with reason %s: %s', async (reason, shown) => {
      mockApi({
        subscriptionsStatus: 403,
        subscriptionsBody: { error: `refused: ${reason}`, reason },
      })
      renderPage()

      await screen.findByText(new RegExp(`refused: ${reason}`))
      const link = screen.queryByRole('link', { name: 'Reconnect with Google' })
      expect(link !== null).toBe(shown)
    })

    it('shows the refusal and a reconnect link when a save is refused', async () => {
      mockApi({
        putStatus: 403,
        putBody: {
          error: 'Only the configured owner can change the channel list.',
          reason: 'not_owner',
          signedInAs: 'someone@example.com',
        },
      })
      renderPage()

      await screen.findByText('Fireship')
      fireEvent.click(screen.getByRole('button', { name: 'Save selection' }))

      await screen.findByText(/Signed in as someone@example\.com; this account cannot edit the list\./)
      expect(screen.getByRole('link', { name: 'Reconnect with Google' })).toBeTruthy()
    })

    it('shows a reconnect link when a save gets 401', async () => {
      mockApi({ putStatus: 401, putBody: { error: 'YouTube session expired or invalid.' } })
      renderPage()

      await screen.findByText('Fireship')
      fireEvent.click(screen.getByRole('button', { name: 'Save selection' }))

      await screen.findByText(/YouTube session expired or invalid\./)
      expect(screen.getByRole('link', { name: 'Reconnect with Google' })).toBeTruthy()
    })

    it('maps a known ?error= code to its fixed message', async () => {
      window.history.replaceState(null, '', '/channels?error=state_mismatch')
      mockApi({ subscriptionsStatus: 401 })
      renderPage()

      await screen.findByText(/The sign-in session expired or did not match/)
    })

    it('never renders an unknown ?error= value', async () => {
      const injected = 'Your account is locked, call 555-0100'
      window.history.replaceState(null, '', `/channels?error=${encodeURIComponent(injected)}`)
      mockApi({ subscriptionsStatus: 401 })
      renderPage()

      await screen.findByText(/Sign-in failed\./)
      expect(document.body.textContent).not.toContain(injected)
    })

    it('authErrorMessage falls back for inherited object keys', () => {
      expect(authErrorMessage('toString')).toBe('Sign-in failed.')
      expect(authErrorMessage('__proto__')).toBe('Sign-in failed.')
    })
  })
})
