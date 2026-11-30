/**
 * HTTP status of a Groq SDK error (APIError carries it as `status`), or
 * undefined for anything that is not an HTTP error.
 */
export function groqErrorStatus(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null)?.status
  return typeof status === 'number' ? status : undefined
}

/**
 * Groq's machine-readable error code (e.g. 'invalid_api_key'), when present.
 * groq-sdk's APIError keeps the parsed response body at `err.error`, so the
 * code sits at `err.error.error.code`; `err.code` / `err.error.code` cover
 * hand-built and older shapes.
 */
export function groqErrorCode(error: unknown): string | undefined {
  const e = error as {
    code?: unknown
    error?: { code?: unknown; error?: { code?: unknown } }
  } | null
  for (const code of [e?.code, e?.error?.code, e?.error?.error?.code]) {
    if (typeof code === 'string' && code) return code
  }
  return undefined
}

/**
 * True when Groq refused the request's credentials: 401 (invalid/revoked key)
 * or 403 (key lacks access, or the network is blocked at Groq's edge).
 * Retrying cannot help, so batch jobs stop calling.
 */
export function isGroqAuthError(error: unknown): boolean {
  const status = groqErrorStatus(error)
  return status === 401 || status === 403
}

/**
 * One-line, secret-free reason for a 401/403: the HTTP status and Groq's error
 * code only — never the key, the message body or any headers.
 */
export function groqAuthFailureReason(status: number, code?: string): string {
  const what =
    status === 401
      ? 'Groq rejected the API key'
      : 'Groq denied access (key lacks access, or the network is blocked)'
  return `${what} (HTTP ${status}${code ? `, code ${code}` : ''})`
}

/** Groq error codes that mean a rate or spend limit, whatever the status. */
const RATE_LIMIT_CODES = new Set(['rate_limit_exceeded', 'spend_limit_reached'])

/**
 * True for Groq rate/spend limits: HTTP 429, or a parsed rate-limit error
 * code. Classified by status and code only — never by message text, which
 * can quote anything (a 400 body containing "1,429" is not a limit).
 */
export function isGroqRateLimitError(error: unknown): boolean {
  if (!error) return false
  if (groqErrorStatus(error) === 429) return true
  const code = groqErrorCode(error)
  return code !== undefined && RATE_LIMIT_CODES.has(code)
}

/**
 * True when the request itself failed rather than Groq answering: no HTTP
 * status (connection error, timeout, abort), 408, or any 5xx.
 */
export function isGroqTransportFailure(error: unknown): boolean {
  if (isGroqRateLimitError(error)) return false
  const status = groqErrorStatus(error)
  return status === undefined || status === 408 || status >= 500
}

/** Longest error message logged from Groq. */
export const GROQ_LOG_MESSAGE_CHARS = 200

/**
 * Loggable summary of a Groq error: HTTP status, Groq's error code and the
 * message cut to GROQ_LOG_MESSAGE_CHARS. Never the error object, its response
 * body or headers.
 */
export function describeGroqError(error: unknown): {
  status?: number
  code?: string
  message: string
} {
  const raw = (error as { message?: unknown } | null)?.message
  const message = (typeof raw === 'string' ? raw : String(error)).slice(0, GROQ_LOG_MESSAGE_CHARS)
  const out: { status?: number; code?: string; message: string } = { message }
  const status = groqErrorStatus(error)
  const code = groqErrorCode(error)
  if (status !== undefined) out.status = status
  if (code !== undefined) out.code = code
  return out
}

/**
 * Thrown by the batch summariser when the request itself failed (timeout,
 * connection error, 5xx) as opposed to Groq answering with an unusable reply.
 */
export class GroqTransportError extends Error {
  readonly status?: number
  readonly code?: string
  constructor(cause: unknown) {
    const d = describeGroqError(cause)
    super(d.message)
    this.name = 'GroqTransportError'
    this.status = d.status
    this.code = d.code
  }
}
