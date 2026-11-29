// Source-name normalization — THESIS_TRACKER_SPEC.md §5 wants clean slugs
// ('reuters', 'ft') in articles.source instead of raw RSS feed titles like
// "Fortune | FORTUNE" or "World - CBSNews.com". The full original source
// object survives in raw_json, so this mapping is lossy by design.

// Hosts that aggregate many publishers — their hostname says nothing about
// the outlet, so URL-based derivation must fall through to the name.
const AGGREGATOR_HOSTS = new Set([
  'news.google.com',
  'feeds.feedburner.com',
  'feedproxy.google.com',
])

// Exact-hostname overrides where the registrable domain's main label is not
// the outlet (subdomain-hosted outlets).
const HOST_OVERRIDES: Record<string, string> = {
  'timesofindia.indiatimes.com': 'timesofindia',
  'news.ycombinator.com': 'hacker-news',
}

// Generic second-level labels (co.uk, com.mx, or.jp, go.com…): when the
// label before the TLD is one of these, the outlet label is one step deeper.
// Covers unlisted country combinations without a full public-suffix list.
const GENERIC_SECOND_LABELS = new Set([
  'co', 'com', 'net', 'org', 'gov', 'edu', 'ac', 'or', 'ne', 'go', 'mil', 'int',
])

// Canonical-slug aliases, applied to slugs from BOTH derivation paths. Keys
// are either domain labels or kebab-cased outlet names; values are the
// canonical slug. Only widely used abbreviations (ft, wsj, bbc, nyt, ap,
// wapo, npr, scmp, dw) plus name-form → domain-label folds that keep Google
// News items (clean name, useless URL) consistent with direct-feed items.
const SLUG_ALIASES: Record<string, string> = {
  // widely used abbreviations
  'nytimes': 'nyt', 'the-new-york-times': 'nyt', 'new-york-times': 'nyt',
  'washingtonpost': 'wapo', 'the-washington-post': 'wapo', 'washington-post': 'wapo',
  'apnews': 'ap', 'ap-news': 'ap', 'associated-press': 'ap',
  'wall-street-journal': 'wsj', 'the-wall-street-journal': 'wsj',
  'financial-times': 'ft',
  'bbci': 'bbc', 'bbc-news': 'bbc',
  'south-china-morning-post': 'scmp',
  'deutsche-welle': 'dw',
  'theguardian': 'guardian', 'the-guardian': 'guardian',
  // name-form → domain-label folds
  'fox-news': 'foxnews', 'fox-business': 'foxbusiness',
  'cbs-news': 'cbsnews', 'nbc-news': 'nbcnews', 'abc-news': 'abcnews',
  'al-jazeera': 'aljazeera', 'sky-news': 'sky',
  'the-verge': 'theverge', 'the-hill': 'thehill', 'the-hill-news': 'thehill',
  'the-atlantic': 'theatlantic', 'the-hindu': 'thehindu',
  'the-independent': 'independent', 'the-independent-uk': 'independent',
  'new-york-post': 'nypost', 'business-insider': 'businessinsider',
  'the-daily-wire': 'dailywire', 'france-24': 'france24',
  'the-conversation': 'theconversation',
  'times-of-india': 'timesofindia', 'the-times-of-india': 'timesofindia',
  'android-central': 'androidcentral', 'android-police': 'androidpolice',
  'live-science': 'livescience', 'the-register': 'theregister',
  'yahoo-finance': 'yahoo', 'yahoo-sports': 'yahoo',
  // URL-label ↔ name-form parity (feeds.skynews.com, feeds.a.dj.com)
  'skynews': 'sky', 'dj': 'wsj',
}

// Words that never identify an outlet on their own — used to discard feed
// title segments like "Top Stories" or "News | …" when picking the segment
// that names the publisher.
const GENERIC_WORDS = new Set([
  'news', 'latest', 'top', 'stories', 'story', 'breaking', 'headlines',
  'today', 'world', 'international', 'national', 'politics', 'business',
  'technology', 'tech', 'science', 'sports', 'us', 'uk', 'home', 'homepage',
  'front', 'page', 'feed', 'feeds', 'rss', 'articles', 'everything', 'just',
  'in', 'english', 'the', 'and', 'of', 'from', 'on', 'channel', 'update',
  'updates', 'video', 'videos',
])

function kebab(text: string): string {
  // \p{L}\p{N} keeps non-Latin outlet names (\u671d\u65e5\u65b0\u805e) distinct instead of
  // collapsing every one of them into the shared 'unknown' bucket.
  return text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '') // strip combining diacritics
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
}

function applyAlias(slug: string): string {
  return SLUG_ALIASES[slug] ?? slug
}

// Main label of the registrable domain: "rss.nytimes.com" → "nytimes",
// "feeds.bbci.co.uk" → "bbci".
function mainDomainLabel(hostname: string): string {
  const labels = hostname.split('.').filter(Boolean)
  if (labels.every((l) => /^\d+$/.test(l))) return '' // IP address, no outlet signal
  if (labels.length <= 1) return labels[0] ?? ''
  let idx = labels.length - 2
  if (idx > 0 && GENERIC_SECOND_LABELS.has(labels[idx])) idx--
  return labels[idx]
}

function slugFromHostname(hostname: string): string | null {
  const host = hostname.toLowerCase().replace(/\.$/, '')
  if (!host || AGGREGATOR_HOSTS.has(host)) return null
  const override = HOST_OVERRIDES[host]
  if (override) return override
  const slug = kebab(mainDomainLabel(host))
  return slug || null
}

function slugFromUrl(url: string): string | null {
  try {
    return slugFromHostname(new URL(url).hostname)
  } catch {
    return null
  }
}

function isAllGeneric(segment: string): boolean {
  const words = kebab(segment).split('-').filter(Boolean)
  return words.length === 0 || words.every((w) => GENERIC_WORDS.has(w))
}

function slugFromName(name: string): string | null {
  const clean = name.trim()
  if (!clean) return null

  // A domain-like token in the name ("World - CBSNews.com", "www.espn.com -
  // TOP") is the strongest outlet signal — treat it as a hostname.
  const domainMatch = clean.match(/(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}/i)
  if (domainMatch) {
    const fromDomain = slugFromHostname(domainMatch[0])
    if (fromDomain) return fromDomain
  }

  // Split on feed-title separators: "|", " - " (hyphen/en/em dash), ": ", ">"
  const segments = clean
    .split(/\s*\|\s*|\s+[-–—]\s+|\s*>\s*|\s*:\s+/)
    .map((s) => s.trim())
    .filter(Boolean)
  if (segments.length === 0) return null

  // Prefer the segment that names the outlet: discard segments made only of
  // generic words ("Top Stories"), then take the shortest (fewest words,
  // earliest on ties) — outlet names are short, headline-ish noise is long.
  const candidates = segments.filter((s) => !isAllGeneric(s))
  const pool = candidates.length > 0 ? candidates : segments
  const best = pool.reduce((a, b) =>
    kebab(b).split('-').length < kebab(a).split('-').length ? b : a
  )
  return kebab(best) || null
}

/**
 * Deterministic, total mapping from a raw RSS source (feed title + URLs) to a
 * clean outlet slug. Each candidate URL is tried in order until one yields a
 * usable hostname — a truthy-but-useless first URL (aggregator host,
 * malformed string) must not shadow a clean publisher article URL. The name
 * is the final fallback. Never returns an empty string.
 */
export function sourceSlug(name: string, urls: (string | null | undefined)[] = []): string {
  for (const url of urls) {
    const fromUrl = url ? slugFromUrl(url) : null
    if (fromUrl) return applyAlias(fromUrl)
  }
  const fromName = slugFromName(name ?? '')
  return fromName ? applyAlias(fromName) : 'unknown'
}

const YOUTUBE_CHANNEL_PATH = /^\/channel\/(UC[A-Za-z0-9_-]{22})\/?$/

/**
 * Outlet slug for a YouTube video: one outlet per channel, so two channels
 * never count as a single source. Prefers the stable channel id from the
 * channel URL (youtube.com/channel/UC…), else the channel title; always
 * prefixed `youtube-`. Already in canonical (kebab) form, so re-slugging it
 * with sourceSlug is a no-op.
 */
export function videoSourceSlug(channelUrl: string | null | undefined, channelName: string): string {
  let channelId: string | null = null
  try {
    const url = new URL(channelUrl || '')
    const host = url.hostname.toLowerCase().replace(/^www\./, '')
    const match = host === 'youtube.com' ? url.pathname.match(YOUTUBE_CHANNEL_PATH) : null
    channelId = match ? match[1] : null
  } catch {}
  const slug = kebab(`youtube ${channelId ?? channelName ?? ''}`)
  return slug || 'youtube'
}

/** The fields articleSourceSlug reads (an Article, or a stored row rebuilt into this shape). */
export interface SlugInput {
  /** Untrusted when read from storage: only the exact value 'video' selects the channel rule */
  sourceType?: unknown
  source?: { name?: string | null; url?: string | null } | null
  url?: string | null
}

/**
 * articles.source for an article: the outlet slug, or for a YouTube video the
 * channel (every video URL is on youtube.com, so the URL cannot tell channels
 * apart). extraUrls are further fallbacks for the outlet rule only.
 */
export function articleSourceSlug(
  article: SlugInput,
  extraUrls: (string | null | undefined)[] = []
): string {
  const name = article.source?.name ?? ''
  if (article.sourceType === 'video') return videoSourceSlug(article.source?.url, name)
  return sourceSlug(name, [article.source?.url, article.url, ...extraUrls])
}
