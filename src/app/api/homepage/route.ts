import { NextResponse } from 'next/server'
import { getHomepageSnapshot } from '@/lib/homepage/dbHomepage'
import { HomepageData as BaseHomepageData } from '@/lib/homepage/homepageGenerator'
import { isProjectPaused } from '@/lib/config/projectState'

// Only a fresh snapshot may be cached by the CDN (a degraded fallback copy is
// no-store, so recovery shows at once); a 503 must reach the
// client every time so its retry sees recovery at once.
// Browsers always revalidate (max-age=0); only the CDN keeps a copy.
const OK_CACHE_CONTROL = 'public, max-age=0, must-revalidate, s-maxage=60, stale-while-revalidate=300'
const NO_STORE = 'no-store'

interface HomepageData extends BaseHomepageData {
  fromCache: boolean
  cacheAge?: number
}

// Serves the same shared snapshot the page renders (see getCachedDbHomepage).
// There is no other source: an empty or unavailable DB is a 503 the client retries.
export async function GET(): Promise<NextResponse<HomepageData | { error: string }>> {
  if (isProjectPaused()) {
    return NextResponse.json(
      { error: 'Project paused. Live homepage generation has been disabled.' },
      { status: 410 }
    )
  }

  console.log('🏠 Homepage API called')
  try {
    const { data: dbHomepage, degraded } = await getHomepageSnapshot()
    if (dbHomepage) {
      return NextResponse.json(
        {
          ...dbHomepage,
          fromCache: true,
          cacheAge: dbHomepage.lastUpdated
            ? Math.floor((Date.now() - new Date(dbHomepage.lastUpdated).getTime()) / (1000 * 60))
            : undefined,
        },
        { headers: { 'Cache-Control': degraded ? NO_STORE : OK_CACHE_CONTROL } }
      )
    }
    console.warn('⚠️ Homepage API: the DB holds no recent stories')
    return NextResponse.json(
      { error: 'Homepage data is not ready yet.' },
      { status: 503, headers: { 'Retry-After': '60', 'Cache-Control': NO_STORE } }
    )
  } catch (error) {
    console.error('❌ Homepage API: snapshot unavailable:', error)
    return NextResponse.json(
      { error: 'Homepage data is temporarily unavailable.' },
      { status: 503, headers: { 'Retry-After': '30', 'Cache-Control': NO_STORE } }
    )
  }
}
