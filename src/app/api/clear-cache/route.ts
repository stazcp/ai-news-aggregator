import { createHash, timingSafeEqual } from 'crypto'
import { clearCache, clearCacheByPattern, clearCacheAll } from '@/lib/cache'
import { NextRequest, NextResponse } from 'next/server'

const sha256 = (value: string) => createHash('sha256').update(value).digest()

function forbidden(error: string, hint?: string) {
  return NextResponse.json({ success: false, error, ...(hint ? { hint } : {}) }, { status: 403 })
}

/** Null when the request carries the configured CACHE_CLEAR_TOKEN, else the 403 response. */
function checkToken(token: unknown): NextResponse | null {
  const envToken = process.env.CACHE_CLEAR_TOKEN
  if (!envToken || envToken.trim() === '') {
    return forbidden(
      'CACHE_CLEAR_TOKEN environment variable is not configured. Cache clearing is disabled.',
      'Set a strong CACHE_CLEAR_TOKEN in your environment variables'
    )
  }
  if (typeof token !== 'string' || token.trim() === '') {
    return forbidden(
      'Token is required for cache clearing.',
      'Pass {"token": "your-secret-token"} with {"all": true}, {"pattern": "..."} or nothing else'
    )
  }
  // Fixed-length digests, so the comparison does not leak the token length
  if (!timingSafeEqual(sha256(token), sha256(envToken))) {
    return forbidden('Invalid token provided.')
  }
  return null
}

// Every branch requires CACHE_CLEAR_TOKEN. Counters, locks and settings are
// never cleared here: they live in tables no cache clear touches.
export async function POST(request: NextRequest) {
  try {
    const body = await request.json().catch(() => ({}))
    const { pattern, all, token } = (body && typeof body === 'object' ? body : {}) as Record<
      string,
      unknown
    >

    const denied = checkToken(token)
    if (denied) return denied

    if (all) {
      // Memory on this instance plus shared summary_cache rows under this environment's prefix
      const result = await clearCacheAll()
      return NextResponse.json({
        success: true,
        message: `Cleared cache: ${result.memory} memory entries, ${result.shared} shared summaries`,
        result,
      })
    }
    if (typeof pattern === 'string' && pattern) {
      const clearedCount = clearCacheByPattern(pattern)
      return NextResponse.json({
        success: true,
        message: `Cleared ${clearedCount} cache entries matching pattern: ${pattern}`,
      })
    }
    clearCache()
    return NextResponse.json({
      success: true,
      message: 'Memory cache cleared successfully',
    })
  } catch (error) {
    console.error('Error clearing cache:', error)
    return NextResponse.json(
      {
        success: false,
        error: 'Failed to clear cache',
      },
      { status: 500 }
    )
  }
}

// For development only - add some protection
export async function GET() {
  if (process.env.NODE_ENV !== 'development') {
    return NextResponse.json({ error: 'Not available in production' }, { status: 403 })
  }

  return NextResponse.json({
    message: 'Use POST to clear cache.',
    options: {
      'memory only': '{"token": "your-secret-token"}',
      'pattern match': '{"pattern": "clusters", "token": "your-secret-token"}',
      'all (memory + shared summaries)': '{"all": true, "token": "your-secret-token"}',
    },
    note: 'Every operation requires CACHE_CLEAR_TOKEN. Counters, locks and settings are never cleared.',
  })
}
