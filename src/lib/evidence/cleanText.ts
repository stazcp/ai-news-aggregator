// HTML → plain text for stored article bodies. Dependency-free.
//
// Two kinds of input, cleaned differently:
//   - cleanHtml: a part carrying real HTML tags (content:encoded, or a stored
//     body's HTML half). Tags are removed by a single left-to-right scan,
//     then entities in the remaining text are decoded once — so text a reader
//     saw as "<br>" (written "&lt;br&gt;") survives as text. Blocks of CSS/JS
//     left as text between the tags are dropped by a strict detector.
//   - cleanSnippet: a tagless part (rss-parser's contentSnippet, plain video
//     descriptions). Entities are decoded once (twice when the decoded text is
//     itself escaped HTML), and runs of script/CSS lines that a tag-stripping
//     snippet leaves behind are dropped.
//
// Cleaned rows are stamped (articles.body_format = 1, migration 008) and never
// cleaned again; isCleanText is the fallback check for rows without a stamp.
import { sliceWholeCodePoints, stripUnstorable } from '@/lib/utils/codePoints'

/** Input-size safeguards: longest tag scanned, longest part cleaned (chars). */
const MAX_TAG_CHARS = 8192
// A known element's tag may be long (embedded player config in an attribute)
const MAX_KNOWN_TAG_CHARS = 65_536
const MAX_PART_CHARS = 2_000_000
const MAX_CODE_LINE_CHARS = 2000

// Elements whose content is never article text
const DROPPED_ELEMENTS = new Set(
  'script style noscript template iframe svg math object select textarea head'.split(' ')
)
// Tags that end a line of text (paragraph breaks survive as "\n")
const BLOCK_TAGS = new Set(
  (
    'address article aside blockquote br caption center dd details dialog div dl dt ' +
    'fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hr li main nav ol ' +
    'p pre section summary table tbody tfoot thead tr ul'
  ).split(' ')
)
// Inline formatting: removed without a separator so "<b>Ex</b>ample" stays one word
const INLINE_TAGS = new Set(
  (
    'a abbr b bdi bdo big cite code del dfn em font i ins kbd mark q s samp small span ' +
    'strike strong sub sup time tt u var wbr'
  ).split(' ')
)
// Other real HTML elements: replaced by a space (images, cells, media, forms)
const OTHER_TAGS = new Set(
  (
    'area audio body button col colgroup data datalist embed html img input label legend ' +
    'link map meta meter optgroup option output param picture progress source td th ' +
    'title track video'
  ).split(' ')
)
const ALL_TAGS = [...BLOCK_TAGS, ...INLINE_TAGS, ...OTHER_TAGS, ...DROPPED_ELEMENTS]
const KNOWN_TAG_NAMES = new Set(ALL_TAGS)

/** A real tag name, or a custom element (amp-img, o:p: hyphen or namespace colon). */
function isTagName(name: string): boolean {
  return KNOWN_TAG_NAMES.has(name) || name.includes('-') || name.includes(':')
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0',
  hellip: '…', mdash: '—', ndash: '–', minus: '−', lsquo: '‘', rsquo: '’', sbquo: '‚',
  ldquo: '“', rdquo: '”', bdquo: '„', laquo: '«', raquo: '»', lsaquo: '‹', rsaquo: '›',
  prime: '′', Prime: '″', bull: '•', middot: '·', dagger: '†', Dagger: '‡', sect: '§',
  para: '¶', copy: '©', reg: '®', trade: '™', deg: '°', plusmn: '±', times: '×',
  divide: '÷', frac12: '½', frac14: '¼', frac34: '¾', sup1: '¹', sup2: '²', sup3: '³',
  micro: 'µ', permil: '‰', euro: '€', pound: '£', yen: '¥', cent: '¢', curren: '¤',
  iexcl: '¡', iquest: '¿', shy: '', zwj: '\u200d', zwnj: '\u200c', thinsp: '\u2009',
  ensp: '\u2002', emsp: '\u2003', larr: '←', rarr: '→', uarr: '↑', darr: '↓', harr: '↔',
  le: '≤', ge: '≥', ne: '≠', asymp: '≈', infin: '∞', alpha: 'α', beta: 'β', gamma: 'γ',
  delta: 'δ', mu: 'μ', pi: 'π', sigma: 'σ', Delta: 'Δ', Omega: 'Ω', szlig: 'ß',
  agrave: 'à', aacute: 'á', acirc: 'â', atilde: 'ã', auml: 'ä', aring: 'å', aelig: 'æ',
  ccedil: 'ç', egrave: 'è', eacute: 'é', ecirc: 'ê', euml: 'ë', igrave: 'ì', iacute: 'í',
  icirc: 'î', iuml: 'ï', ntilde: 'ñ', ograve: 'ò', oacute: 'ó', ocirc: 'ô', otilde: 'õ',
  ouml: 'ö', oslash: 'ø', ugrave: 'ù', uacute: 'ú', ucirc: 'û', uuml: 'ü', yacute: 'ý',
  yuml: 'ÿ', Agrave: 'À', Aacute: 'Á', Acirc: 'Â', Atilde: 'Ã', Auml: 'Ä', Aring: 'Å',
  AElig: 'Æ', Ccedil: 'Ç', Egrave: 'È', Eacute: 'É', Ecirc: 'Ê', Euml: 'Ë', Iacute: 'Í',
  Ntilde: 'Ñ', Oacute: 'Ó', Ouml: 'Ö', Oslash: 'Ø', Uacute: 'Ú', Uuml: 'Ü', scaron: 'š',
  Scaron: 'Š', oelig: 'œ', OElig: 'Œ', zcaron: 'ž', Zcaron: 'Ž',
}
const ENTITY = /&(?:#[xX]([0-9a-fA-F]{1,6})|#([0-9]{1,7})|([a-zA-Z][a-zA-Z0-9]{1,31}));/g

function fromCodePoint(cp: number, match: string): string {
  // NUL and out-of-range references are dropped. Surrogate halves are kept as
  // code units: WordPress emits emoji as "&#55357;&#56898;", and the pair
  // recombines here; an unpaired half is removed by stripUnstorable afterwards.
  if (!Number.isFinite(cp) || cp === 0 || cp > 0x10ffff) return ''
  if (cp >= 0xd800 && cp <= 0xdfff) return String.fromCharCode(cp)
  try {
    return String.fromCodePoint(cp)
  } catch {
    return match
  }
}

function decodeOne(match: string, hex?: string, dec?: string, name?: string): string {
  if (hex) return fromCodePoint(parseInt(hex, 16), match)
  if (dec) return fromCodePoint(parseInt(dec, 10), match)
  const named = NAMED_ENTITIES[name as string]
  return named === undefined ? match : named
}

/** Decodes named, decimal and hex character references, once. */
export function decodeEntities(text: string): string {
  return text.replace(ENTITY, decodeOne)
}

/** True when text holds a character reference that decodeEntities would change. */
function hasDecodableEntity(text: string): boolean {
  ENTITY.lastIndex = 0
  for (let m = ENTITY.exec(text); m; m = ENTITY.exec(text)) {
    if (decodeOne(m[0], m[1], m[2], m[3]) !== m[0]) {
      ENTITY.lastIndex = 0
      return true
    }
  }
  return false
}

const TAG_NAME_AT = /<(\/?)([a-zA-Z][a-zA-Z0-9:-]{0,63})/y
interface Segment {
  /** Separator before the text: '', ' ' or '\n' */
  sep: string
  /** Decoded text between tags */
  text: string
  /** Inside a code/pre/kbd/samp element: shown code, never treated as markup or dropped */
  code: boolean
}

interface Stripped {
  segments: Segment[]
  alts: string[]
}

// Elements whose text is shown code (kept verbatim: no second round, no code-block drop)
const CODE_ELEMENTS = new Set(['code', 'pre', 'kbd', 'samp'])
// Formatting that can split a word across elements ("fan<em>tastic</em>"): no space at its boundary
const WORD_SPLITTING = new Set(['span', 'strong', 'b', 'em', 'i'])

const ALT_ATTR = /\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i

interface TagScan {
  /** Chars still allowed for long quote-aware scans in this part (keeps the scan linear) */
  budget: number
}

/**
 * End index of the tag opened at lt (its ">"), or -1. The short scan never
 * passes the next "<". When it finds no end outside quotes, the first ">"
 * before the next "<" ends the tag (broken quoting: class="a"b">). Only when
 * there is none, for a known element whose quoted attribute holds a "<"
 * (player configs, inline HTML in data-*), a longer quote-aware scan runs,
 * within a per-part budget.
 */
function findTagEnd(html: string, from: number, lt: number, known: boolean, scan: TagScan): number {
  const limit = Math.min(html.length, lt + MAX_TAG_CHARS)
  let quote = 0
  let j = from
  let ltInQuote = false
  for (; j < limit; j++) {
    const c = html.charCodeAt(j)
    if (c === 60 /* < */) {
      if (quote) ltInQuote = true
      break
    }
    if (quote) {
      if (c === quote) quote = 0
    } else if (c === 34 || c === 39) {
      quote = c
    } else if (c === 62 /* > */) {
      return j
    }
  }
  // Unpaired quote (alt='the agent's camera', class="a"b">): the tag ends at
  // the first ">" before the next "<"
  for (let k = from; k < j; k++) if (html.charCodeAt(k) === 62) return k
  if (known && (ltInQuote || j === limit) && scan.budget > 0) {
    const longLimit = Math.min(html.length, lt + MAX_KNOWN_TAG_CHARS, j + scan.budget)
    let q = 0
    let k = from
    for (; k < longLimit; k++) {
      const c = html.charCodeAt(k)
      if (q) {
        if (c === q) q = 0
      } else if (c === 34 || c === 39) {
        q = c
      } else if (c === 62) {
        break
      } else if (c === 60) {
        k = longLimit
        break
      }
    }
    scan.budget -= k - from
    if (k < longLimit && html.charCodeAt(k) === 62) return k
  }
  return -1
}

const LEADING_WORD = /^[\p{L}\p{N}]+/u
const TRAILING_WORD = /[\p{L}\p{N}]+$/u

/**
 * Removes tags, comments, declarations and dropped elements in one linear
 * pass; decodes entities in the text between them. Collects image alt text.
 *
 * A run of consecutive tags becomes one separator: "\n" when it holds a block
 * tag, " " for other elements, and for inline-only runs nothing — except a
 * space where one inline element closes and another opens between two whole
 * words ("<a>Brazil</a><a>Jacobin</a>"). A single letter or digit is not a
 * whole word here (drop caps, "x<sup>2</sup>"), no space is ever added before
 * punctuation, and none at a span/strong/b/em/i boundary, which can fall
 * inside a word ("fan<em>tastic</em>").
 */
function stripTags(input: string): Stripped {
  // CDATA markers only wrap the HTML inside them
  const html = input.split('<![CDATA[').join('').split(']]>').join('')
  const lower = html.toLowerCase()
  const segments: Segment[] = []
  const alts: string[] = []
  // Open code/pre/kbd/samp elements around the current text
  let codeDepth = 0
  const closeCache = new Map<string, number>()
  const scan: TagScan = { budget: Math.max(4 * MAX_KNOWN_TAG_CHARS, html.length) }
  // Next "-->" at or after the current comment; -1 once none is left (cached)
  let commentEnd = -2
  // The tag run since the last text
  let runSep: '' | ' ' | '\n' = ''
  let runClosed: string | null = null
  let runInlineSwitch = false
  let runWordSplitting = false
  let prevText = ''
  let textStart = 0
  let i = 0
  const strongest = (sep: '' | ' ' | '\n') => {
    if (sep === '\n' || (sep === ' ' && runSep === '')) runSep = sep
  }
  const flush = (end: number) => {
    if (end <= textStart) return
    const text = decodeEntities(html.slice(textStart, end))
    let sep = runSep
    if (sep === '' && runInlineSwitch && !runWordSplitting) {
      const before = TRAILING_WORD.exec(prevText)?.[0] ?? ''
      const after = LEADING_WORD.exec(text)?.[0] ?? ''
      if (before.length >= 2 && after.length >= 2) sep = ' '
    }
    segments.push({ sep, text, code: codeDepth > 0 })
    prevText = text
    runSep = ''
    runClosed = null
    runInlineSwitch = false
    runWordSplitting = false
  }
  for (;;) {
    const lt = html.indexOf('<', i)
    if (lt < 0) break
    if (html.startsWith('<!--', lt)) {
      if (commentEnd !== -1 && commentEnd < lt + 4) commentEnd = html.indexOf('-->', lt + 4)
      const end = commentEnd
      flush(lt)
      strongest(' ')
      i = textStart = end < 0 ? lt + 4 : end + 3
      continue
    }
    const next = html.charCodeAt(lt + 1)
    if (next === 33 /* ! */ || next === 63 /* ? */) {
      const end = findTagEnd(html, lt + 2, lt, false, scan)
      if (end < 0) {
        i = lt + 1
        continue
      }
      flush(lt)
      strongest(' ')
      i = textStart = end + 1
      continue
    }
    TAG_NAME_AT.lastIndex = lt
    const m = TAG_NAME_AT.exec(html)
    const name = m?.[2].toLowerCase()
    if (!m || !name || !isTagName(name)) {
      i = lt + 1 // a literal "<" in text: "a < b", "<3", "x<y and y>z"
      continue
    }
    const end = findTagEnd(html, lt + m[0].length, lt, KNOWN_TAG_NAMES.has(name), scan)
    if (end < 0) {
      i = lt + 1
      continue
    }
    flush(lt)
    const closing = m[1] === '/'
    if (!closing && DROPPED_ELEMENTS.has(name)) {
      // Search positions only increase, so one cached lookup per element name
      // keeps this linear even with many unclosed elements
      let close = closeCache.get(name)
      if (close === undefined || (close >= 0 && close <= end)) {
        close = lower.indexOf(`</${name}`, end + 1)
        closeCache.set(name, close)
      }
      const closeEnd = close >= 0 ? html.indexOf('>', close) : -1
      strongest(' ')
      i = textStart = closeEnd >= 0 ? closeEnd + 1 : end + 1
      continue
    }
    if (name === 'img') {
      const alt = ALT_ATTR.exec(html.slice(lt, end + 1))
      const text = alt ? (alt[1] ?? alt[2] ?? '').trim() : ''
      if (text) alts.push(decodeEntities(text))
    }
    if (CODE_ELEMENTS.has(name)) codeDepth = closing ? Math.max(0, codeDepth - 1) : codeDepth + 1
    if (BLOCK_TAGS.has(name)) strongest('\n')
    else if (INLINE_TAGS.has(name)) {
      if (closing) {
        runClosed = name
        if (WORD_SPLITTING.has(name)) runWordSplitting = true
      } else if (runClosed !== null) {
        runInlineSwitch = true
        if (WORD_SPLITTING.has(name)) runWordSplitting = true
      }
    } else strongest(' ')
    i = textStart = end + 1
  }
  flush(html.length)
  if (runSep) segments.push({ sep: runSep, text: '', code: false })
  return { segments, alts }
}

const joinSegments = (segments: Segment[]) => segments.map((g) => g.sep + g.text).join('')

/** Collapses runs of spaces, keeps one "\n" per paragraph break, trims every line. */
export function normalizeWhitespace(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[\u200b\ufeff]/g, '')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ ?\n\s*/g, '\n')
    .trim()
}

// "The post <title> appeared first on <site>." — the WordPress RSS footer.
const WORDPRESS_FOOTER = /^The post .{1,400} appeared first on .{1,200}$/
// Google News' trailing link line, often glued to the last publisher name
const GOOGLE_NEWS_TEMPLATE =
  /[ \t]*(?:See more headlines (?:&|and) perspectives|View Full Coverage) on Google News[ \t]*$/gim

function stripBoilerplate(text: string): string {
  let t = normalizeWhitespace(text.replace(GOOGLE_NEWS_TEMPLATE, ''))
  // To a fixpoint: a feed can append the footer more than once. Only the last
  // line is tested, so the cost does not grow with the text.
  for (let round = 0; round < 10; round++) {
    const cut = t.lastIndexOf('\n') + 1
    const last = t.slice(cut)
    if (last.length > 700 || !WORDPRESS_FOOTER.test(last)) break
    t = normalizeWhitespace(t.slice(0, cut))
  }
  return t
}

// Script/CSS text with no surrounding tag (a snippet keeps the content of the
// <script>/<style> elements it strips). A line is code-like when it ends like
// a statement or block ("{", "}", ";") or starts with a JS keyword; weak lines
// (ending ")" / "," with code punctuation) only extend a run. A run is dropped
// with >= 3 strong lines, or 2 strong lines in a run of >= 4.
const STRONG_CODE_LINE =
  /^(?:[{}()[\];,.'"\s]+|.*[{};]|(?:var|let|const|function|return|if|else|for|while|try|catch)\b.*[({=;]|\/\/.*|(?:window|document|console)\..*)$/
// An undecoded entity ("&foo;") is prose that happens to end in ";"
const ENDS_IN_ENTITY = /&#?[a-zA-Z0-9]{1,31};$/
// Object-literal lines: `key: "value",`, `key:`, `"string",`, `fn(arg)`
const WEAK_CODE_LINE = /^[A-Za-z_$][\w$.]*\s*:(?:\s.*)?$|^\S.*[(=:"].*[),:[{"]$|^"[^"]*",?$/
const isStrongCodeLine = (line: string) =>
  line.length <= MAX_CODE_LINE_CHARS && STRONG_CODE_LINE.test(line) && !ENDS_IN_ENTITY.test(line)
const isWeakCodeLine = (line: string) =>
  line.length <= MAX_CODE_LINE_CHARS && WEAK_CODE_LINE.test(line)
const isCodeRun = (lines: number, strong: number) => strong >= 3 || (strong >= 2 && lines >= 4)

/** Removes runs of script/CSS lines left as plain text. Snippet text only. */
export function dropCodeRuns(text: string, onDrop?: (run: string[]) => void): string {
  const out: string[] = []
  let run: string[] = []
  let strong = 0
  const flush = () => {
    if (!isCodeRun(run.length, strong)) out.push(...run)
    else onDrop?.(run)
    run = []
    strong = 0
  }
  for (const line of text.split('\n')) {
    const isStrong = isStrongCodeLine(line)
    if (isStrong || (run.length > 0 && isWeakCodeLine(line))) {
      run.push(line)
      if (isStrong) strong++
    } else {
      flush()
      out.push(line)
    }
  }
  flush()
  return out.join('\n')
}

// CSS rules and JS statements left as TEXT inside an HTML part (outside any
// <style>/<script>). Stricter than the snippet detector: only lines shaped
// like code, never a line that is merely ";"-terminated, so lists and verse
// from HTML elements stay.
const HTML_BRACE_LINE =
  /^(?:\S[^{}]*\{\s*|\S[^{}]*\{[^{}]*;|\s*\}[\s)\];,]*|[^{}\s][^{}]*\{[^{}]*\}[\s;,)]*)$/
const HTML_CODE_LINE = new RegExp(
  [
    HTML_BRACE_LINE.source,
    // CSS declaration: "display: none;", "--x: 1;"
    String.raw`^-{0,2}[a-z][a-z-]*\s*:\s*[^;{}\n]+;$`,
    // JS statements and calls with code punctuation
    String.raw`^(?:var|let|const|return|function|if|else|for|while|try|catch|throw)\b.*[;{]$`,
    String.raw`^[\w$.\[\]'"]+\s*(?:=|\+=|\()[^\n]*[;{,(]$`,
    // Object-literal lines: key: "value",  key: 12,  key:  "string",
    String.raw`^[A-Za-z_$][\w$]*\s*:\s*(?:"[^"]*"|'[^']*'|-?[\d.]+|true|false|null|\{|\[|[A-Za-z_$][\w$.]*\(.*\))?\s*,?$`,
    String.raw`^"[^"]*",?$`,
    // Closers and calls: "]);", "})", 'h("p", { class: "x" }),'
    String.raw`^\s*[\]})][\s)\];,]*$`,
    String.raw`^[\w$.]+\((?:.*[)\],;{[(])?$`,
  ]
    .map((src) => `(?:${src})`)
    .join('|')
)
const MIN_HTML_CODE_RUN = 5
const MIN_HTML_CODE_BRACES = 2
// One long line of minified CSS rules or a JS statement (an inline graphic's
// stylesheet or data): dropped on its own. Both patterns are brace-delimited,
// so matching stays linear.
const LONG_CODE_LINE_MIN_CHARS = 200
const LONG_CSS_LINE = /^(?:[^{}]*\{(?:[^{}]|\{[^{}]*\})*\})+\s*$/
const LONG_JS_LINE = /^\(?\s*(?:window\.|document\.|var\s|let\s|const\s|function\b|\(function\b)[^\n]*[;})\]]\s*$/

function isLongCodeLine(line: string): boolean {
  if (line.length < LONG_CODE_LINE_MIN_CHARS) return false
  const braces = (line.match(/\{/g) || []).length
  if (braces >= 3 && (line.match(/:/g) || []).length >= braces && LONG_CSS_LINE.test(line)) return true
  return /[{[]/.test(line) && LONG_JS_LINE.test(line)
}

/**
 * Drops CSS/JS left as text in HTML-derived text: runs of >= 5 code-shaped
 * lines with >= 2 brace lines, and single long lines of minified CSS or JS.
 */
export function dropHtmlCodeBlocks(text: string): string {
  const out: string[] = []
  let run: string[] = []
  let braces = 0
  const flush = () => {
    if (run.length < MIN_HTML_CODE_RUN || braces < MIN_HTML_CODE_BRACES) {
      out.push(...run.filter((l) => !isLongCodeLine(l)))
    }
    run = []
    braces = 0
  }
  for (const line of text.split('\n')) {
    // Lines of shown code (marked by cleanHtml) are never dropped and end any run
    const shown = line.includes(CODE_MARK)
    const long = !shown && isLongCodeLine(line)
    if (long || (!shown && line.length <= MAX_CODE_LINE_CHARS && HTML_CODE_LINE.test(line))) {
      run.push(line)
      if (long || HTML_BRACE_LINE.test(line)) braces++
    } else {
      flush()
      out.push(line)
    }
  }
  flush()
  return out.join('\n')
}

/**
 * Size safeguard: a part over MAX_PART_CHARS is cut at the last whitespace
 * before the cap, with one warning naming the article.
 */
function cap(s: string, label?: string): string {
  if (s.length <= MAX_PART_CHARS) return s
  const window = s.slice(MAX_PART_CHARS - 10_000, MAX_PART_CHARS)
  const ws = window.search(/\s\S*$/)
  const cut = ws >= 0 ? MAX_PART_CHARS - 10_000 + ws : MAX_PART_CHARS
  console.warn(`⚠️ ${label ?? 'article'}: text part of ${s.length} chars cut to ${cut} at the size cap`)
  return sliceWholeCodePoints(s, 0, cut)
}
const finish = (s: string) => normalizeWhitespace(stripUnstorable(s).replace(/\u00a0/g, ' '))

// Internal mark (private-use code point) on lines that came from shown code;
// removed before cleanHtml returns
const CODE_MARK = '\uE000'
const CODE_MARK_ALL = /\uE000/g

/** Plain text of a part carrying HTML. Image alt text is kept when nothing else is. */
export function cleanHtml(input: string | null | undefined, label?: string): string {
  if (!input) return ''
  const first = stripTags(cap(input, label).replace(CODE_MARK_ALL, ''))
  let segments = first.segments
  // Markup a feed escaped inside its HTML (decoded by the first round) gets a
  // second and last round when the prose is HTML-shaped; shown code never does
  const prose = segments.filter((g) => !g.code).map((g) => g.text).join('\n')
  if (isHtmlShaped(prose, false)) {
    segments = segments.map((g) => (g.code ? g : { ...g, text: joinSegments(stripTags(g.text).segments) }))
  }
  const text = segments
    .map((g) => g.sep + (g.code && g.text ? CODE_MARK + g.text.replace(/\n/g, '\n' + CODE_MARK) : g.text))
    .join('')
  const clean = stripBoilerplate(normalizeWhitespace(dropHtmlCodeBlocks(finish(text)).replace(CODE_MARK_ALL, '')))
  if (clean) return clean
  return stripBoilerplate(finish([...new Set(first.alts)].join('\n')))
}

const CLOSING_TAG_G = new RegExp(`</(?:${ALL_TAGS.join('|')})\\s*>`, 'gi')
const MATCHED_PAIR = new RegExp(
  `<(${ALL_TAGS.join('|')})\\b[^<>]{0,${MAX_TAG_CHARS}}>[^<]{0,100000}</\\1\\s*>`,
  'i'
)
const STARTS_WITH_TAG = new RegExp(`^\\s*<(?:${ALL_TAGS.join('|')})\\b`, 'i')

/**
 * Decoded text that is itself HTML rather than prose mentioning a tag: two or
 * more closing tags, or a matched element ("<i>x</i>"). For a tagless part
 * (a whole feed field) the matched element must also open the text, so
 * "Remember to close your </div> tags" or "Use <b>bold</b>" stays prose.
 */
export function isHtmlShaped(text: string, tagless = true): boolean {
  CLOSING_TAG_G.lastIndex = 0
  let closing = 0
  while (CLOSING_TAG_G.exec(text) && ++closing < 2) {
    /* count up to two */
  }
  CLOSING_TAG_G.lastIndex = 0
  if (closing >= 2) return true
  if (closing === 0 || !MATCHED_PAIR.test(text)) return false
  return !tagless || STARTS_WITH_TAG.test(text)
}

/**
 * Plain text of a tagless part: entities decoded once, stray script/CSS lines
 * dropped. A part whose decoded text is itself HTML (a feed that escaped its
 * markup) is cleaned as HTML — a second and last decoding round. Prose that
 * merely mentions a tag ("Use the <br> tag") stays text.
 */
export function cleanSnippet(
  input: string | null | undefined,
  onCodeDrop?: (run: string[]) => void,
  label?: string
): string {
  if (!input) return ''
  const decoded = decodeEntities(cap(input, label))
  if (isHtmlShaped(decoded, true)) return cleanHtml(decoded, label)
  return stripBoilerplate(dropCodeRuns(finish(decoded), onCodeDrop))
}

/** cleanHtml for a part with real tags, cleanSnippet otherwise. */
export function htmlToText(
  input: string | null | undefined,
  onCodeDrop?: (run: string[]) => void,
  label?: string
): string {
  if (!input) return ''
  return hasHtmlTag(input) ? cleanHtml(input, label) : cleanSnippet(input, onCodeDrop, label)
}

/**
 * Text the way rss-parser builds a feed's contentSnippet: every tag removed
 * but script/style CONTENT kept, entities decoded. Comparison only.
 */
export function naiveText(html: string | null | undefined): string {
  if (!html) return ''
  const capped = html.length > MAX_PART_CHARS ? html.slice(0, MAX_PART_CHARS) : html
  return decodeEntities(capped.replace(/<[^<>]{0,8192}>/g, ''))
}

const KNOWN_TAG = new RegExp(`</?(?:${ALL_TAGS.join('|')})\\b[^<>]{0,${MAX_TAG_CHARS}}>|<!--`, 'i')

/** Index of the first real HTML tag (or comment), or -1. */
export function firstHtmlTag(text: string): number {
  const m = KNOWN_TAG.exec(text)
  return m ? m.index : -1
}

/** True when text carries at least one real HTML tag or comment (not a stray "<"). */
export function hasHtmlTag(text: string): boolean {
  return KNOWN_TAG.test(text)
}

/**
 * Clean form: normalised whitespace, no real tags, no decodable entities, no
 * boilerplate tails. The fallback skip for rows with no body_format stamp
 * (ingested before migration 008 was applied): a body in clean form is left
 * as is. A clean body that legitimately shows tag-like text ("<br>") is not in
 * clean form; only the stamp protects that.
 */
export function isCleanText(text: string): boolean {
  return (
    text === normalizeWhitespace(text) &&
    !text.includes('\u00a0') &&
    !hasHtmlTag(text) &&
    !hasDecodableEntity(text) &&
    stripUnstorable(text) === text &&
    stripBoilerplate(text) === text
  )
}
