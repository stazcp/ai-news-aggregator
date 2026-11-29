// Authorization for owner-only YouTube requests (listing subscriptions,
// changing the channel list). Only the configured owner can change the channel
// list: the signed-in Google account's verified email must appear in
// YOUTUBE_OWNER_EMAILS. Fails closed when the variable is unset. Never log
// email addresses or tokens here.
import { NextRequest, NextResponse } from 'next/server'
import { GoogleApiError, verifyAccessToken, type VerifiedGoogleToken } from './google'
import { YOUTUBE_OWNER_EMAILS_ENV_VAR, YT_ACCESS_TOKEN_COOKIE } from './constants'

export type OwnerDecision =
  | 'allowed'
  | 'no_owner_configured'
  | 'owner_list_invalid'
  | 'email_missing'
  | 'email_unverified'
  | 'not_owner'

// Printable ASCII without spaces: addresses outside it are refused, never
// case-folded (Unicode case mapping is not a safe identity comparison)
const ASCII_EMAIL = /^[\x21-\x7E]+@[\x21-\x7E]+$/

/** Trimmed, ASCII-lowercased address, or null when it is not a plain ASCII address. */
function normalizeEmail(value: string): string | null {
  const trimmed = value.trim()
  if (!ASCII_EMAIL.test(trimmed)) return null
  return trimmed.replace(/[A-Z]/g, (c) => c.toLowerCase())
}

export interface OwnerConfig {
  /** Valid owner addresses, normalized */
  owners: string[]
  /** Non-empty entries that were refused (not a plain ASCII address) */
  rejected: number
}

/**
 * Parses YOUTUBE_OWNER_EMAILS: comma-separated, trimmed, surrounding quotes
 * stripped (a value pasted as "a@x.com" or 'a@x.com'), case-insensitive.
 * Entries that are not plain ASCII addresses are refused and counted.
 */
export function getOwnerConfig(): OwnerConfig {
  const raw = process.env[YOUTUBE_OWNER_EMAILS_ENV_VAR] ?? ''
  const entries = raw
    .split(',')
    .map((entry) => entry.trim().replace(/^["']+|["']+$/g, '').trim())
    .filter((entry) => entry !== '')
  const owners = entries.map(normalizeEmail).filter((email): email is string => email !== null)
  return { owners, rejected: entries.length - owners.length }
}

/** Valid owner emails from YOUTUBE_OWNER_EMAILS (see getOwnerConfig). */
export function getOwnerEmails(): string[] {
  return getOwnerConfig().owners
}

/** Decides whether a verified token's identity may change the channel list. */
export function checkOwner(
  identity: VerifiedGoogleToken,
  config: OwnerConfig | string[] = getOwnerConfig()
): OwnerDecision {
  const { owners, rejected } = Array.isArray(config) ? { owners: config, rejected: 0 } : config
  if (owners.length === 0) return rejected > 0 ? 'owner_list_invalid' : 'no_owner_configured'
  if (!identity.email) return 'email_missing'
  if (!identity.emailVerified) return 'email_unverified'
  const presented = normalizeEmail(identity.email)
  return presented !== null && owners.includes(presented) ? 'allowed' : 'not_owner'
}

const NOT_CONFIGURED_MESSAGE =
  `Changing the channel list is disabled: set the ${YOUTUBE_OWNER_EMAILS_ENV_VAR} ` +
  "environment variable to the owner's Google account email (comma-separated for several)."

const REFUSAL_MESSAGES: Record<Exclude<OwnerDecision, 'allowed'>, string> = {
  no_owner_configured: NOT_CONFIGURED_MESSAGE,
  owner_list_invalid:
    `Changing the channel list is disabled: ${YOUTUBE_OWNER_EMAILS_ENV_VAR} has no valid addresses ` +
    '(use plain ASCII email addresses, separated by commas).',
  email_missing:
    'This YouTube sign-in did not include an email address. Sign in again via /api/youtube/auth.',
  email_unverified:
    'Your Google account email is not verified, so it cannot change the channel list.',
  not_owner: 'Only the configured owner can change the channel list.',
}

/** Body of a 403 from requireChannelOwner. */
export interface OwnerRefusalBody {
  error: string
  reason: Exclude<OwnerDecision, 'allowed'>
  /** not_owner only: the signed-in account's own verified email, so the owner can see which address to configure */
  signedInAs?: string
  /** no_owner_configured only */
  missing?: string[]
}

/**
 * Gate for routes that act for the owner (reading subscriptions, changing the
 * channel list). Returns null when the request may proceed, otherwise the
 * error response to send: 401 (no or invalid YouTube session), 502 (Google
 * unreachable), 403 (no owner configured / not the owner / email missing or
 * unverified). Session checks come first, so a caller without a valid session
 * only ever sees the 401.
 */
// Refusals depend on the caller's session: never let a cache store or share one
function refuse(body: object, status: number): NextResponse {
  return NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } })
}

export async function requireChannelOwner(request: NextRequest): Promise<NextResponse | null> {
  const accessToken = request.cookies.get(YT_ACCESS_TOKEN_COOKIE)?.value
  if (!accessToken) {
    return refuse({ error: 'Not connected to YouTube. Visit /api/youtube/auth to sign in.' }, 401)
  }

  let identity: VerifiedGoogleToken | null
  try {
    identity = await verifyAccessToken(accessToken)
  } catch (error) {
    const message = error instanceof GoogleApiError ? error.message : 'unknown error'
    console.error('Failed to verify YouTube access token:', message)
    return refuse({ error: 'Could not verify YouTube session' }, 502)
  }
  if (!identity) {
    return refuse(
      { error: 'YouTube session expired or invalid. Sign in again via /api/youtube/auth.' },
      401
    )
  }

  const decision = checkOwner(identity)
  if (decision === 'allowed') return null

  const body: OwnerRefusalBody = { error: REFUSAL_MESSAGES[decision], reason: decision }
  if (decision === 'no_owner_configured') body.missing = [YOUTUBE_OWNER_EMAILS_ENV_VAR]
  // Verified by Google at this point (not_owner is only reached past the check)
  if (decision === 'not_owner' && identity.email) body.signedInAs = identity.email.trim()
  return refuse(body, 403)
}
