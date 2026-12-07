/**
 * Deterministic detectors for kinds of card that crowd a news front page
 * without being one news event: shopping roundups, newscast wraps and sport. Pure and free of
 * Next imports (used by the ingest script and the homepage selection).
 */
import { matchesTopic } from '@/lib/topics'

/**
 * The fallback shopping-roundup detector, used only when a story has no LLM
 * `kind` (storyClassifier). Named patterns; a headline matching one is a
 * roundup. "deal" alone is not enough (trade deal, peace deal): it must be
 * plural and shopping-shaped, or carry a sale event or a retail price.
 */
export const SHOPPING_ROUNDUP_PATTERNS: Record<string, RegExp> = {
  /** "Best early Cyber Monday deals", "the 31 best Amazon deals" */
  bestDeals: /\bbest\b[^.?!]{0,60}\b(deals|discounts|sales|bargains)\b/i,
  /** A sale event with a deal word; needs RETAIL_SHAPE too (see saleEventIsRetail) */
  saleEvent:
    /\b(black friday|cyber monday|cyber week|prime day|prime big deal days?|boxing day)\b[^.?!]{0,50}\b(deals?|sales?|discounts?|savings|offers|bargains)\b|\b(deals?|sales?|discounts?|savings|offers|bargains)\b[^.?!]{0,50}\b(black friday|cyber monday|cyber week|prime day|boxing day)\b/i,
  /** Coupons and codes, including sportsbook promo codes */
  coupons: /\b(coupons?|promo codes?|discount codes?|bonus codes?|voucher codes?)\b/i,
  /** Retail price drops: "40% off", "$300 off", "record low price", "all-time low $359" */
  priceDrop:
    /\b\d{1,3}\s?% off\b|\$\d[\d,.]*\s?off\b|\b(record|all-time|lowest)[- ]low (price|prices)\b|\blowest price\b|\ball-time low (of |at )?\$\d|\bprice (drop|cut)s?\b|\bdrops? to (a |its )?(record|all-time|lowest) (low|price)\b|\bdrops? to \$\d|\b(cheapest|lowest) (ever|yet)\b|\b(deep|huge|flash) sale\b|\bcrash(es|ed)? to \$\d|\bprice even lower\b/i,
  /** Buying guides and gift lists */
  buyingGuide: /\b(buying guide|gift guide|gift ideas|best gifts?|gifts? for (him|her|kids|dads?|moms?|everyone))\b/i,
  /** Deal-post formats: "Deal: ...", "Deal | ...", "deals worth shopping", "deals live" */
  dealPost:
    /^\s*deals?\s*[:|]|\bdeals?\s+(worth|you can|to shop|live\b|still live|of the day)|\bshop (these|the best|now)\b/i,
}

/**
 * The retail/list shape a sale-event headline needs to be a roundup rather
 * than reporting about the season ("Black Friday deals starting earlier this
 * year?", "Walmart teams up with Meta to bring Black Friday deals to..."): a
 * price, a saving, a numbered list, "best", "on sale", or "deals are here".
 */
export const RETAIL_SHAPE =
  /\$\d|\b\d{1,3}\s?%|\bsave\b|\bsaving\b|\b\d+\+?\s+(best|favou?rite|hand-picked|top|great|early|deals?|discounts?)\b|\bbest\b|\bon sale\b|\b(deals?|sale|sales) (are|is) (here|live)\b|\b(now )?live\b|\bwe(’|')ve found\b|\bunder \$|\bcheapest\b|\bbuy\b/i

/**
 * Reporting ABOUT markets or the sales season is news, not a roundup:
 * "Black Friday sales rise nearly 6%", "Americans pour $13.1B into Black
 * Friday online shopping", "Bitcoin drops to $55,000", "Oil drops to $58 a
 * barrel". A headline with a market verb, an aggregate figure or a traded
 * asset is never a roundup.
 */
export const MARKET_NEWS_EXCLUSION =
  /\b(sales|spending|shopping|shoppers)\b[^.?!]{0,30}\b(rise|rises|rose|risen|fall|falls|fell|climb|climbs|climbed|jump|jumps|jumped|surge|surges|surged|slump|slumps|dip|dips|grow|grows|grew|beat|beats|beating|top|tops|hit|hits)\b|\$\d[\d.,]*\s?(b|bn|billion|m|mn|million|trillion)\b|\b(billion|trillion)\b|\bshoppers (spent|spend)\b|\b(adobe analytics|retail federation)\b|\b(bitcoin|btc|ether|ethereum|crypto|cryptocurrency|token|oil|crude|brent|gold|silver|copper|stocks?|shares|dow|nasdaq|s&p|futures|yen|yuan|rupee|dollar|euro|sterling|treasur(y|ies)|bonds?|yields?|barrel|gas prices|mortgage rates?|tariffs?|interest rates?)\b/i

/** Which named pattern a headline matches, or null. */
export function shoppingRoundupPattern(headline: string): string | null {
  if (MARKET_NEWS_EXCLUSION.test(headline)) return null
  for (const [name, re] of Object.entries(SHOPPING_ROUNDUP_PATTERNS)) {
    if (!re.test(headline)) continue
    if (name === 'saleEvent' && !RETAIL_SHAPE.test(headline)) continue
    return name
  }
  return null
}

export function isShoppingRoundupHeadline(headline: string): boolean {
  return shoppingRoundupPattern(headline) !== null
}

/** A story is a roundup when at least this share of its distinct headlines are. */
export const ROUNDUP_STORY_SHARE = 0.5

export function isShoppingRoundupStory(headlines: string[]): boolean {
  const distinct = [...new Set(headlines.map((h) => h.trim().toLowerCase()).filter(Boolean))]
  if (distinct.length === 0) return false
  const hits = distinct.filter(isShoppingRoundupHeadline).length
  return hits / distinct.length >= ROUNDUP_STORY_SHARE
}

/**
 * A newscast or bulletin wrap: one item covering a whole programme or several
 * unrelated stories ("News Wrap: ...", "12/2: CBS Evening News", "Latest news
 * bulletin | December 2nd", "... and more top headlines"). Its words overlap
 * many events, so it must not seed or join a news card.
 */
export const NEWSCAST_WRAP_PATTERNS: RegExp[] = [
  /^\s*(\w+\s+)?news wrap\b/i,
  /^\s*\d{1,2}\/\d{1,2}(\/\d{2,4})?\s*:\s/,
  /\bnews bulletin\s*[|:-]/i,
  /\b(evening news|nightly news|world news tonight|newshour)\s*(full (episode|broadcast|show))?\s*$/i,
  /\bfull (episode|broadcast|show)\b/i,
  /\band (more )?(other )?top headlines\b/i,
]

export function isNewscastWrapHeadline(headline: string): boolean {
  return NEWSCAST_WRAP_PATTERNS.some((re) => re.test(headline))
}

/** Stored categories that are specific about sport. */
export const SPORTS_CATEGORIES = new Set(['sports', 'sport'])
/**
 * Stored categories too broad to say whether a story is sport; only for these
 * do the Sports topic keywords decide. A specific non-sport category
 * (Technology, Business, ...) is never sport.
 */
export const GENERIC_CATEGORIES = new Set([
  'world news',
  'us news',
  'news',
  'culture',
  'analysis',
  'opinion',
  'other',
  '',
])

/** Sport: a sports category, or a generic category whose title matches the Sports topic keywords. */
export function isSportsStory(category: string | null | undefined, title: string): boolean {
  const c = (category ?? '').trim().toLowerCase()
  if (SPORTS_CATEGORIES.has(c)) return true
  if (!GENERIC_CATEGORIES.has(c)) return false
  return matchesTopic('Sports', title)
}
