jest.mock('@/components/FrontPage/FrontPageClient', () => ({ __esModule: true, default: () => null }))
jest.mock('@/lib/homepage/dbHomepage', () => ({ getHomepageSnapshot: jest.fn() }))

import Home, { revalidate } from '../page'
import { getHomepageSnapshot } from '@/lib/homepage/dbHomepage'

const mockRead = getHomepageSnapshot as jest.Mock
const originalEnv = process.env

beforeEach(() => {
  process.env = { ...originalEnv, PROJECT_PAUSED: 'false' }
  jest.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  process.env = originalEnv
  jest.restoreAllMocks()
})

describe('front page prebuild', () => {
  it('is revalidated on a timer, not rendered per request', () => {
    expect(revalidate).toBe(300)
  })

  it('a failed refresh throws, so the previous page stays up', async () => {
    mockRead.mockRejectedValue(new Error('db down'))
    await expect(Home()).rejects.toThrow('db down')
  })

  it.each([
    ['a fallback copy', { data: { storyClusters: [], lastUpdated: 'x' }, degraded: true }],
    ['no stories', { data: null, degraded: false }],
  ])('a refresh that finds only %s throws too', async (_name, snapshot) => {
    mockRead.mockResolvedValue(snapshot)
    await expect(Home()).rejects.toThrow('not refreshed')
  })

  it('a failed read does not break a deployment build', async () => {
    process.env.NEXT_PHASE = 'phase-production-build'
    mockRead.mockRejectedValue(new Error('db down'))
    expect((await Home()).props.initial).toBeUndefined()
  })
})
