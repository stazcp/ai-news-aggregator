import { NextRequest, NextResponse } from 'next/server'
import {
  fetchAllSubscriptions,
  GoogleApiError,
  missingGoogleEnvVars,
  QUOTA_ERROR_REASONS,
} from '@/lib/youtube/google'
import { YT_ACCESS_TOKEN_COOKIE } from '@/lib/youtube/constants'
import { isProjectPaused } from '@/lib/config/projectState'
import { requireChannelOwner } from '@/lib/youtube/ownerAuth'

// Every response is per-user (the owner's subscriptions, or why they were
// refused): never let a cache store or share one
function noStoreJson(body: unknown, init?: { status?: number }): NextResponse {
  return NextResponse.json(body, { ...init, headers: { 'Cache-Control': 'no-store' } })
}

// List the signed-in owner's YouTube subscriptions using the short-lived
// access token cookie. The token is never logged or returned.
export async function GET(request: NextRequest) {
  if (isProjectPaused()) {
    return noStoreJson(
      { error: 'Project paused. YouTube subscriptions have been disabled.' },
      { status: 410 }
    )
  }

  // 503 (not 401) when OAuth is unconfigured, so the picker shows a neutral
  // "not available" notice instead of a Connect button that cannot work.
  // Variable names are logged server-side only, never returned.
  const missing = missingGoogleEnvVars()
  if (missing.length > 0) {
    console.warn(`YouTube subscriptions unavailable: missing ${missing.join(', ')}`)
    return noStoreJson({ error: 'YouTube is not available yet' }, { status: 503 })
  }

  // Owner only: listing spends the project's YouTube API quota, and only the
  // owner can save a selection from it anyway
  const refusal = await requireChannelOwner(request)
  if (refusal) return refusal
  const accessToken = request.cookies.get(YT_ACCESS_TOKEN_COOKIE)!.value

  try {
    const channels = await fetchAllSubscriptions(accessToken)
    return noStoreJson({ channels })
  } catch (error) {
    // A 403 with a quota reason is not an auth problem: keep the cookie and
    // surface a retry-later error instead of a misleading re-auth loop.
    if (
      error instanceof GoogleApiError &&
      error.status === 403 &&
      error.reason &&
      QUOTA_ERROR_REASONS.includes(error.reason)
    ) {
      return noStoreJson(
        { error: 'YouTube API quota exceeded. Try again later.' },
        { status: 429 }
      )
    }

    if (error instanceof GoogleApiError && (error.status === 401 || error.status === 403)) {
      const response = noStoreJson(
        { error: 'YouTube session expired or was revoked. Sign in again via /api/youtube/auth.' },
        { status: 401 }
      )
      // Drop the stale token cookie
      response.cookies.set(YT_ACCESS_TOKEN_COOKIE, '', {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'lax',
        path: '/',
        maxAge: 0,
      })
      return response
    }

    const message = error instanceof GoogleApiError ? error.message : 'unknown error'
    console.error('Failed to fetch YouTube subscriptions:', message)
    return noStoreJson({ error: 'Failed to fetch YouTube subscriptions' }, { status: 502 })
  }
}
