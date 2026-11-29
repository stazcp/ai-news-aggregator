import { NextResponse } from 'next/server'
import { getCachedData } from '@/lib/cache'
import { refreshCacheInBackground, tryAcquireGenerationLock } from '@/lib/homepage/backgroundRefresh'
import { getCachedDbHomepage } from '@/lib/homepage/dbHomepage'
import { HomepageData as BaseHomepageData } from '@/lib/homepage/homepageGenerator'
import { ENV_DEFAULTS, envString } from '@/lib/config/env'
import { isProjectPaused } from '@/lib/config/projectState'

interface HomepageData extends BaseHomepageData {
  fromCache: boolean
  cacheAge?: number
}

type HomepageRefreshMode = 'cron-only' | 'request-refresh' | 'request-generate'

function getHomepageRefreshMode(): HomepageRefreshMode {
  const configured = envString('HOMEPAGE_REFRESH_MODE', ENV_DEFAULTS.homepageRefreshMode).trim()
  if (
    configured === 'cron-only' ||
    configured === 'request-refresh' ||
    configured === 'request-generate'
  ) {
    return configured
  }
  return 'cron-only'
}

export async function GET(): Promise<NextResponse<HomepageData | { error: string }>> {
  if (isProjectPaused()) {
    return NextResponse.json(
      { error: 'Project paused. Live homepage generation has been disabled.' },
      { status: 410 }
    )
  }

  try {
    console.log('🏠 Homepage API called')
    const refreshMode = getHomepageRefreshMode()

    // DB-backed homepage is the primary read path; the legacy snapshot path
    // below (per-instance memory, with its HOMEPAGE_REFRESH_MODE semantics)
    // remains the fallback.
    try {
      const dbHomepage = await getCachedDbHomepage()
      if (dbHomepage) {
        console.log('🗄️ Serving DB-backed homepage data')
        return NextResponse.json({
          ...dbHomepage,
          fromCache: true,
          cacheAge: dbHomepage.lastUpdated
            ? Math.floor((Date.now() - new Date(dbHomepage.lastUpdated).getTime()) / (1000 * 60))
            : undefined,
        })
      }
      console.log('🗄️ DB homepage empty, falling back to cache path')
    } catch (dbError) {
      console.error('❌ DB homepage read failed, falling back to cache path:', dbError)
    }

    const cachedHomepage = await getCachedData('homepage-result')

    if (cachedHomepage) {
      console.log('⚡ Serving cached homepage data')

      const lastUpdate = cachedHomepage.lastUpdated
      const cacheAge = lastUpdate ? Date.now() - new Date(lastUpdate).getTime() : Infinity
      const cacheAgeMinutes = Math.floor(cacheAge / (1000 * 60))
      const sixHoursInMs = 6 * 60 * 60 * 1000

      if (
        (refreshMode === 'request-refresh' || refreshMode === 'request-generate') &&
        cacheAge > sixHoursInMs
      ) {
        console.log(`🔄 Triggering background refresh (cache is ${cacheAgeMinutes} minutes old)`)
        refreshCacheInBackground().catch((error) => {
          console.error('Background refresh failed:', error)
        })
      }

      return NextResponse.json({
        ...cachedHomepage,
        fromCache: true,
        cacheAge: cacheAgeMinutes,
      })
    }

    console.warn('⚠️ Cache miss detected!')

    const refreshInProgress = await getCachedData('refresh-in-progress')

    if (refreshInProgress) {
      console.log('⏳ Refresh already in progress, returning 503')
      return NextResponse.json(
        {
          error: 'Data is being refreshed. Please try again in a moment.',
          refreshing: true,
          fromCache: false,
        },
        { status: 503, headers: { 'Retry-After': '10' } }
      )
    }

    if (refreshMode !== 'request-generate') {
      return NextResponse.json(
        {
          error:
            `Homepage cache is not ready yet. Current homepage refresh mode is "${refreshMode}".`,
        },
        { status: 503, headers: { 'Retry-After': '60' } }
      )
    }

    // Fail closed: without the cross-instance lock (held elsewhere, or store
    // error) this instance does not generate.
    if (!(await tryAcquireGenerationLock())) {
      return NextResponse.json(
        {
          error: 'Data is being refreshed. Please try again in a moment.',
          refreshing: true,
          fromCache: false,
        },
        { status: 503, headers: { 'Retry-After': '30' } }
      )
    }

    console.warn(
      '🚨 No cache and no refresh in progress - generating initial data (this may take 30-60s)'
    )
    console.warn('📋 This should only happen when HOMEPAGE_REFRESH_MODE=request-generate.')

    try {
      const { generateFreshHomepage } = await import('@/lib/homepage/homepageGenerator')
      const homepageData = await generateFreshHomepage()

      return NextResponse.json({
        ...homepageData,
        fromCache: false,
      })
    } catch (genError) {
      console.error('❌ Failed to generate initial data:', genError)
      refreshCacheInBackground().catch(console.error)
      throw genError
    }
  } catch (error) {
    console.error('❌ Homepage API error:', error)
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Failed to load homepage data' },
      { status: 500 }
    )
  }
}
