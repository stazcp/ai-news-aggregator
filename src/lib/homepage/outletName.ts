import { articleSourceSlug, type SlugInput } from '@/lib/evidence/sourceSlug'

/**
 * Reader-facing outlet names by canonical slug (sourceSlug). Stored source
 * names are feed titles ("Al Jazeera – Breaking News, World News and Video…").
 */
const OUTLET_NAMES: Record<string, string> = {
  abc: 'ABC Australia',
  abcnews: 'ABC News',
  aljazeera: 'Al Jazeera',
  allafrica: 'AllAfrica',
  allsides: 'AllSides',
  androidcentral: 'Android Central',
  androidpolice: 'Android Police',
  ap: 'AP News',
  arstechnica: 'Ars Technica',
  bbc: 'BBC',
  bitcoinmagazine: 'Bitcoin Magazine',
  bloomberg: 'Bloomberg',
  breitbart: 'Breitbart',
  businessinsider: 'Business Insider',
  cbc: 'CBC',
  cbsnews: 'CBS News',
  cnbc: 'CNBC',
  cnn: 'CNN',
  coinspeaker: 'Coinspeaker',
  cointelegraph: 'Cointelegraph',
  crypto: 'crypto.news',
  dailymail: 'Daily Mail',
  dailywire: 'The Daily Wire',
  deutschlandfunk: 'Deutschlandfunk',
  dw: 'Deutsche Welle',
  engadget: 'Engadget',
  espn: 'ESPN',
  euronews: 'Euronews',
  factcheck: 'FactCheck.org',
  fortune: 'Fortune',
  foxbusiness: 'Fox Business',
  foxnews: 'Fox News',
  france24: 'France 24',
  freethoughtblogs: 'Freethought Blogs',
  ft: 'Financial Times',
  globalnews: 'Global News',
  guardian: 'The Guardian',
  'hacker-news': 'Hacker News',
  independent: 'The Independent',
  irishtimes: 'The Irish Times',
  israelnationalnews: 'Israel National News',
  japantimes: 'The Japan Times',
  koin: 'KOIN',
  latimes: 'Los Angeles Times',
  lemonde: 'Le Monde',
  livescience: 'Live Science',
  macrumors: 'MacRumors',
  marketwatch: 'MarketWatch',
  mexiconewsdaily: 'Mexico News Daily',
  motherjones: 'Mother Jones',
  nba: 'NBA.com',
  nbcnews: 'NBC News',
  newyorker: 'The New Yorker',
  npr: 'NPR',
  nypost: 'New York Post',
  nyt: 'The New York Times',
  oilprice: 'OilPrice.com',
  oregonlive: 'The Oregonian',
  pbs: 'PBS',
  phys: 'Phys.org',
  politico: 'Politico',
  profootballrumors: 'Pro Football Rumors',
  rawstory: 'Raw Story',
  reuters: 'Reuters',
  scmp: 'South China Morning Post',
  sky: 'Sky News',
  space: 'Space.com',
  straitstimes: 'The Straits Times',
  techmeme: 'Techmeme',
  techpowerup: 'TechPowerUp',
  techradar: 'TechRadar',
  theatlantic: 'The Atlantic',
  theblaze: 'Blaze Media',
  theconversation: 'The Conversation',
  thehill: 'The Hill',
  thehindu: 'The Hindu',
  theintercept: 'The Intercept',
  thenationalnews: 'The National',
  theregister: 'The Register',
  theverge: 'The Verge',
  time: 'TIME',
  timesofindia: 'The Times of India',
  tomshardware: "Tom's Hardware",
  triyaknews: 'TriYakNews',
  upi: 'UPI',
  videocardz: 'VideoCardz',
  wapo: 'The Washington Post',
  wsj: 'The Wall Street Journal',
  yahoo: 'Yahoo',
}

// Slugs derived from a feed's name rather than its address, for outlets that
// also arrive under a domain slug. Folded so one outlet is never counted twice.
const SAME_OUTLET: Record<string, string> = {
  'los-angeles-times': 'latimes',
  'the-japan-times': 'japantimes',
}

const FEED_TITLE_NOISE = /[|>:]|\s[-–—]\s|^latest\b|\brss\b|\bfeeds?\b/i
const MAX_NAME_CHARS = 32

function titleize(slug: string): string {
  return slug
    .split('-')
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ')
}

export interface Outlet {
  slug: string
  name: string
}

/** The outlet behind an article: a stable key to count by, and the name readers see. */
export function outletOf(article: SlugInput): Outlet {
  const raw = articleSourceSlug(article)
  const slug = SAME_OUTLET[raw] ?? raw
  const known = Object.hasOwn(OUTLET_NAMES, slug) ? OUTLET_NAMES[slug] : undefined
  if (known) return { slug, name: known }
  const feedTitle = (article.source?.name ?? '').replace(/\s+/g, ' ').trim()
  const usable =
    feedTitle && feedTitle.length <= MAX_NAME_CHARS && !FEED_TITLE_NOISE.test(feedTitle)
  return { slug, name: usable ? feedTitle : titleize(slug) }
}
