// Node environment: the page is a server component, rendered to HTML here
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ChannelsPage, { generateMetadata } from '../page'

// The real client fetches /api/youtube/*; stand it in so no requests are made
jest.mock('@/components/Channels/ChannelsClient', () => ({
  __esModule: true,
  default: () => <div data-testid="channels-client">CLIENT</div>,
}))

const ENV_KEYS = [
  'PROJECT_PAUSED',
  'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET',
  'GOOGLE_REDIRECT_URI',
  'YOUTUBE_OWNER_EMAILS',
] as const

const saved: Record<string, string | undefined> = {}
const fetchSpy = jest.fn()

beforeEach(() => {
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key]
    delete process.env[key]
  }
  process.env.PROJECT_PAUSED = 'false'
  fetchSpy.mockReset()
  global.fetch = fetchSpy as unknown as typeof fetch
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
})

function configureGoogle() {
  process.env.GOOGLE_CLIENT_ID = 'id'
  process.env.GOOGLE_CLIENT_SECRET = 'secret'
  process.env.GOOGLE_REDIRECT_URI = 'https://example.test/api/youtube/callback'
}

function renderHtml(): string {
  return renderToStaticMarkup(<ChannelsPage />)
}

function expectComingSoon(html: string) {
  expect(html).toMatch(/<h1[^>]*>YouTube channels — coming soon<\/h1>/)
  expect(html).toContain('Videos from selected channels will appear here alongside the news.')
  expect(html.match(/href="\/"/g)).toHaveLength(1)
  expect(html).not.toContain('CLIENT')
  expect(html).not.toMatch(/Connect|GOOGLE_|YOUTUBE_OWNER_EMAILS|callback|\/api\/youtube/)
  expect(fetchSpy).not.toHaveBeenCalled()
}

describe('/channels page', () => {
  it('shows the coming-soon card when nothing is configured', () => {
    expectComingSoon(renderHtml())
  })

  it('shows the coming-soon card when Google is configured but no owner is listed', () => {
    configureGoogle()
    expectComingSoon(renderHtml())
  })

  it('shows the coming-soon card when the owner list has no valid address', () => {
    configureGoogle()
    process.env.YOUTUBE_OWNER_EMAILS = 'not-an-email, '
    expectComingSoon(renderHtml())
  })

  it('shows the coming-soon card when an owner is listed but a Google variable is missing', () => {
    configureGoogle()
    delete process.env.GOOGLE_CLIENT_SECRET
    process.env.YOUTUBE_OWNER_EMAILS = 'owner@example.com'
    expectComingSoon(renderHtml())
  })

  it('shows the paused/offline copy, not coming soon, when paused and not configured', () => {
    process.env.PROJECT_PAUSED = 'true'
    const html = renderHtml()
    expect(html).toContain('AI News Aggregator is offline.')
    expect(html).not.toMatch(/coming soon/i)
    expect(html).not.toContain('CLIENT')
  })

  it('uses coming-soon metadata when not configured and the original when configured', () => {
    expect(generateMetadata().title).toBe('YouTube channels — coming soon')
    configureGoogle()
    process.env.YOUTUBE_OWNER_EMAILS = 'owner@example.com'
    expect(generateMetadata().title).toBe('YouTube Channels - AI News Aggregator')
  })

  it('renders the existing channels client when fully configured', () => {
    configureGoogle()
    process.env.YOUTUBE_OWNER_EMAILS = 'owner@example.com'
    const html = renderHtml()
    expect(html).toContain('CLIENT')
    expect(html).not.toMatch(/coming soon/i)
  })
})
