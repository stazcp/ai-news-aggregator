// articleBody / compactStoredBody behaviour on real-shaped feed items: what
// rss-parser hands newsService (description = contentSnippet, the plain
// snippet; content = content:encoded HTML, or the description HTML when a
// feed has no content:encoded) and what old rows hold in articles.body.
import { articleBody, compactStoredBody, dropRepeatedHalf } from '../persist'
import { cleanHtml, cleanSnippet, dropCodeRuns, hasHtmlTag, htmlToText, isCleanText } from '../cleanText'
import { Article } from '@/types'

function item(fields: Partial<Article>): Article {
  return {
    id: 'a1',
    title: 'Fed holds rates steady',
    url: 'https://example.com/a',
    urlToImage: '',
    publishedAt: '2026-11-29T10:00:00Z',
    source: { name: 'Example', url: 'https://example.com' },
    category: 'Business',
    ...fields,
  }
}

const WORDPRESS_CONTENT = `<p>The Federal Reserve held its benchmark rate at 4.25% on Wednesday, citing &#8220;solid&#8221; job gains.</p>
<figure class="wp-block-image size-large"><img decoding="async" width="1024" height="683" src="https://example.com/wp-content/uploads/fed.jpg" alt="Jerome Powell at a press conference" srcset="https://example.com/fed-300x200.jpg 300w, https://example.com/fed.jpg 1024w" sizes="(max-width: 1024px) 100vw, 1024px" /><figcaption class="wp-element-caption">Powell speaks in Washington.</figcaption></figure>
<p>Markets had priced in a hold. The S&amp;P&nbsp;500 rose 0.4% after the decision &#8212; its third gain this week.</p>
<!-- /wp:paragraph -->
<p>The post <a href="https://example.com/fed-holds">Fed holds rates steady</a> appeared first on <a href="https://example.com">Example News</a>.</p>`

describe('articleBody: WordPress content:encoded', () => {
  const article = item({
    // rss-parser's snippet of the <description> excerpt, decoded, footer included
    description:
      'The Federal Reserve held its benchmark rate at 4.25% on Wednesday, citing “solid” job gains. […]\nThe post Fed holds rates steady appeared first on Example News.',
    content: WORDPRESS_CONTENT,
  })
  const body = articleBody(article)

  it('stores plain text: no tags, attributes, comments or entities', () => {
    expect(body).not.toMatch(/<|&#|&amp;|&nbsp;|srcset|wp-block|wp:paragraph/)
  })

  it('keeps paragraph breaks as single newlines and decodes entities', () => {
    expect(body).toBe(
      [
        'The Federal Reserve held its benchmark rate at 4.25% on Wednesday, citing “solid” job gains.',
        'Powell speaks in Washington.',
        'Markets had priced in a hold. The S&P 500 rose 0.4% after the decision — its third gain this week.',
      ].join('\n')
    )
  })

  it('keeps the lead once: the truncated excerpt is dropped for the full text', () => {
    expect(body.match(/benchmark rate/g)).toHaveLength(1)
  })

  it('drops the "The post … appeared first on …" footer', () => {
    expect(body).not.toMatch(/appeared first on/)
  })
})

describe('articleBody: description-only feed (content falls back to the description HTML)', () => {
  it('stores the text once', () => {
    const html =
      '<p>Shares of <b>Acme</b> fell 5% after the company cut its outlook.</p><p>Analysts expect more cuts.</p>'
    const article = item({
      description: 'Shares of Acme fell 5% after the company cut its outlook.\nAnalysts expect more cuts.',
      content: html,
    })
    expect(articleBody(article)).toBe(
      'Shares of Acme fell 5% after the company cut its outlook.\nAnalysts expect more cuts.'
    )
  })

  it('stores a plain description as is when there is no content', () => {
    expect(articleBody(item({ description: '  A plain\tsnippet  with  spaces. ' }))).toBe(
      'A plain snippet with spaces.'
    )
  })
})

describe('articleBody: CDATA', () => {
  it('unwraps CDATA sections and strips the markup inside them', () => {
    const article = item({ content: '<![CDATA[<p>Oil rose 2% on supply fears.</p><p>Brent hit $90.</p>]]>' })
    expect(articleBody(article)).toBe('Oil rose 2% on supply fears.\nBrent hit $90.')
  })

  it('drops the opener of a CDATA section a feed truncated', () => {
    expect(htmlToText('<![CDATA[<p>Cut off mid-way')).toBe('Cut off mid-way')
  })
})

describe('articleBody: entity-encoded text', () => {
  it('decodes named, decimal and hex references once', () => {
    const article = item({
      description: 'AT&amp;T &#8217;s profit &#x2014; up 3% &lt; forecast &hellip;',
    })
    expect(articleBody(article)).toBe('AT&T ’s profit — up 3% < forecast …')
  })

  it('decodes a double-encoded reference once, as a reader would see it', () => {
    const body = articleBody(item({ content: '<p>AT&amp;amp;T</p>' }))
    expect(body).toBe('AT&amp;T')
    // Shows an entity, so it is not "clean form": only the body_format stamp keeps it from a re-clean
    expect(isCleanText(body)).toBe(false)
  })

  it('recombines WordPress surrogate-pair references and drops a lone half', () => {
    expect(htmlToText('Launch &#55357;&#56960; today')).toBe('Launch 🚀 today')
    expect(htmlToText('Broken &#55357; half')).toBe('Broken half')
    expect(htmlToText('nul &#0; byte')).toBe('nul byte')
  })

  it('leaves unknown entities and plain ampersands alone', () => {
    expect(htmlToText('R&D at AT&T &unknownthing; ok')).toBe('R&D at AT&T &unknownthing; ok')
  })
})

describe('articleBody: an article that is only an image', () => {
  it('falls back to the title (body is NOT NULL)', () => {
    const article = item({
      description: '',
      content:
        '<figure><img src="https://example.com/chart.png" alt="" width="800" height="600"/></figure>',
    })
    expect(articleBody(article)).toBe('Fed holds rates steady')
  })

  it('cleans an entity-bearing title used as the fallback', () => {
    expect(articleBody(item({ title: 'Q&amp;A: rates', content: '<img src="x.png">' }))).toBe('Q&A: rates')
  })
})

describe('articleBody: other real feed shapes', () => {
  it('Google News: one link plus the publisher in <font>', () => {
    const html =
      '<a href="https://news.google.com/rss/articles/CBMi?oc=5" target="_blank">Chip export rules tightened</a>&nbsp;&nbsp;<font color="#6f6f6f">Reuters</font>'
    const article = item({ description: 'Chip export rules tightened  Reuters', content: html })
    expect(articleBody(article)).toBe('Chip export rules tightened Reuters')
  })

  it('Hacker News: keeps the "Comments URL:" template text clustering keys on', () => {
    const html =
      '<p>Article URL: <a href="https://example.org/post">https://example.org/post</a></p>\n<p>Comments URL: <a href="https://news.ycombinator.com/item?id=1">https://news.ycombinator.com/item?id=1</a></p>\n<p>Points: 12</p>\n<p># Comments: 3</p>'
    const body = articleBody(item({ content: html }))
    expect(body).toBe(
      'Article URL: https://example.org/post\nComments URL: https://news.ycombinator.com/item?id=1\nPoints: 12\n# Comments: 3'
    )
    expect(/\bcomments\s+url\s*:/i.test(body)).toBe(true)
  })

  it('YouTube: a plain multi-line video description is kept, line breaks included', () => {
    const description = 'New episode!\n\nChapters:\n0:00 Intro\n1:23 Main topic\n\nhttps://example.com/links'
    expect(articleBody(item({ content: description, sourceType: 'video' }))).toBe(
      'New episode!\nChapters:\n0:00 Intro\n1:23 Main topic\nhttps://example.com/links'
    )
  })

  it('AP: drops inline ad/newsletter scripts, both as <script> and as snippet text', () => {
    const script = `(function () {
  var EMBED_ID = "ap-readmore-embed";
  var MQ = "(max-width: 767px)";
  function onReady(fn) {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", fn);
    }
  }
})();`
    const css = `#ap-readmore-embed {
  display: none;
  margin: 0;
}`
    const content = `<p>KATHMANDU, Nepal (AP) — Rescue operations resumed on Saturday.</p><style>${css}</style><script>${script}</script><p>Nearly 600 people died.</p>`
    // rss-parser's snippet keeps the script/style TEXT, between the paragraphs
    const description = `KATHMANDU, Nepal (AP) — Rescue operations resumed on Saturday.\n${css}\n${script}\nNearly 600 people died.`
    const body = articleBody(item({ description, content }))
    expect(body).toBe('KATHMANDU, Nepal (AP) — Rescue operations resumed on Saturday.\nNearly 600 people died.')
  })

  it('drops script, style, noscript and iframe content, and SVG markup', () => {
    const html =
      '<p>Text</p><script>var a = "<p>not text</p>";</script><style>p{color:red}</style><noscript>Enable JS</noscript><iframe src="x">fallback</iframe><svg><path d="M0 0"/></svg><p>More</p>'
    expect(htmlToText(html)).toBe('Text\nMore')
  })

  it('keeps inline words joined and separates block and cell content', () => {
    expect(htmlToText('<p><b>Ex</b>ample</p><table><tr><td>a</td><td>b</td></tr></table>')).toBe(
      'Example\na b'
    )
  })

  it('does not treat plain-text comparisons as tags', () => {
    expect(htmlToText('Revenue rose <5% and x<y and y>z')).toBe('Revenue rose <5% and x<y and y>z')
  })

  it('pairs no quotes across tags in broken markup (an apostrophe inside alt=\'…\')', () => {
    const html =
      "<img src='https://example.com/a.jpg' alt='A federal agent's body camera.'/><p>Cameras could help.</p><p>(Image credit: Someone)</p><img src='https://example.com/pixel.png' />"
    expect(htmlToText(html)).toBe('Cameras could help.\n(Image credit: Someone)')
  })

  it('keeps a ">" inside a quoted attribute from ending the tag', () => {
    expect(htmlToText('<a title="a > b" href="x">link</a> text')).toBe('link text')
  })
})

describe('htmlToText contract', () => {
  const samples = [
    WORDPRESS_CONTENT,
    'plain\r\ntext\u00a0with\u200bodd   spacing\n\n\nand gaps',
    '<ul><li>one</li><li>two</li></ul>',
    'x<y and y>z &unknown; R&D',
  ]

  it.each(samples.map((s, i) => [i, s]))('is idempotent (sample %i)', (_i, s) => {
    const once = htmlToText(s as string)
    expect(htmlToText(once)).toBe(once)
  })

  it('never adds invisible marker characters', () => {
    for (const s of [...samples, 'Use the &lt;br&gt; tag', '<p>AT&amp;amp;T</p>']) {
      expect(htmlToText(s)).not.toMatch(/[\u2060\u200b\ufeff]/)
    }
  })

  it('returns "" for empty input', () => {
    expect(htmlToText(undefined)).toBe('')
    expect(htmlToText('')).toBe('')
    expect(htmlToText('<p> </p>')).toBe('')
  })

  it('normalizes whitespace: CRLF, NBSP and zero-width characters, one newline per break', () => {
    expect(htmlToText('a\r\n\r\n b\u00a0\u00a0c\u200bd\n\n\ne')).toBe('a\nb cd\ne')
  })

  const MB = 1_000_000
  it.each([
    ['unclosed "<a " repeated', '<a '.repeat(MB / 3)],
    ['unclosed quoted attribute repeated', '<a title="x '.repeat(MB / 12)],
    ['unclosed <script> repeated', '<script>x '.repeat(MB / 10)],
    ['unclosed comments', '<!-- x '.repeat(MB / 7)],
    ['tags without names', '< <x <1 '.repeat(MB / 8)],
    ['entities', '&amp;&#8217;&bogus;'.repeat(MB / 19)],
    ['one long code-like line', 'a(b=c,'.repeat(MB / 6)],
    ['many short code-like lines', 'x = {\n'.repeat(MB / 6)],
    ['footer-like lines', `The post ${'x'.repeat(390)} appeared first on ${'y'.repeat(190)}\n`.repeat(MB / 620)],
    ['Google News template text', 'See more headlines & perspectives on Google News '.repeat(MB / 50)],
  ])('cleans 1 MB of adversarial input (%s) well under a second', (_name, input) => {
    for (const run of [cleanHtml, cleanSnippet, (s: string) => compactStoredBody(s, 't')]) {
      const started = Date.now()
      run(input as string)
      expect(Date.now() - started).toBeLessThan(800)
    }
  })
})

describe('dropCodeRuns', () => {
  it('keeps prose paragraphs that happen to end in ";" or "{"', () => {
    const prose = 'He listed three things: housing; food;\nThe vote was close; very close.\nThen it ended.'
    expect(dropCodeRuns(prose)).toBe(prose)
  })

  it('keeps prose lines ending in an undecoded entity', () => {
    const prose = 'One &#8220;quote&#8221;\nTwo &rdquo;\nThree &hellip;'
    expect(dropCodeRuns(prose)).toBe(prose)
  })

  it('drops a config object and a CSS block', () => {
    const text = `Lead.\nwindow.CONFIG = {\nproductTitle: "Laptop",\nlongDescription:\n"Thin and light.",\npurchaseLinkText: "Shop"\n};\nTail.`
    expect(dropCodeRuns(text)).toBe('Lead.\nTail.')
    expect(dropCodeRuns('Lead.\n.x {\ndisplay: none;\n}\nTail.')).toBe('Lead.\nTail.')
  })
})

describe('compactStoredBody (rows stored before clean ingest)', () => {
  it('splits the old "description\\n\\ncontent" shape and keeps the lead once', () => {
    const stored =
      'The Federal Reserve held its benchmark rate at 4.25% on Wednesday, citing “solid” job gains. […]\nThe post Fed holds rates steady appeared first on Example News.\n\n' +
      WORDPRESS_CONTENT
    const cleaned = compactStoredBody(stored, 'Fed holds rates steady')
    expect(cleaned).toBe(
      articleBody(
        item({
          description:
            'The Federal Reserve held its benchmark rate at 4.25% on Wednesday, citing “solid” job gains. […]\nThe post Fed holds rates steady appeared first on Example News.',
          content: WORDPRESS_CONTENT,
        })
      )
    )
  })

  it('cleans a body that is HTML from the first character', () => {
    expect(compactStoredBody('<p>Only <i>HTML</i></p>', 't')).toBe('Only HTML')
  })

  it('leaves an already-clean body unchanged (that is how the backfill skips it)', () => {
    const clean = 'First paragraph.\nSecond paragraph with AT&T and x<y.'
    expect(compactStoredBody(clean, 't')).toBe(clean)
  })

  it('keeps both halves when the snippet is not the lead of the content', () => {
    expect(compactStoredBody('A different teaser.\n\n<p>The body text.</p>', 't')).toBe(
      'A different teaser.\nThe body text.'
    )
  })

  it('never empties a row: an image-only body becomes the title', () => {
    expect(compactStoredBody('<img src="x.jpg" alt="">', 'A title')).toBe('A title')
  })

  it('is idempotent on its own output', () => {
    const stored = 'Lead text.\n\n<p>Lead text. And more.</p><p>Second.</p>'
    const once = compactStoredBody(stored, 't')
    expect(once).toBe('Lead text. And more.\nSecond.')
    expect(compactStoredBody(once, 't')).toBe(once)
  })

  it('never drops both halves when each holds the other\'s paragraphs', () => {
    const out = compactStoredBody('Para two.\nPara one.\n\n<p>Para one.</p><p>Para two.</p>', 't')
    expect(out).toMatch(/Para one\./)
    expect(out).toMatch(/Para two\./)
  })
})

describe('hasHtmlTag', () => {
  it('recognises real tags only', () => {
    expect(hasHtmlTag('<p>x</p>')).toBe(true)
    expect(hasHtmlTag('x<y and y>z')).toBe(false)
    expect(hasHtmlTag('<3 you')).toBe(false)
  })
})

// Shapes found in production rows by review
describe('review classes', () => {

  it('AP: prefers the HTML text over a longer snippet that carries the embed scripts', () => {
    const embed = `(function () {
  var EMBED_ID = "ap-readmore-embed";
  function onReady(fn) {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", fn);
    }
  }
  onReady(function () { window.apReady = true; });
})();`
    const content =
      '<p>KATHMANDU, Nepal (AP) — Rescue operations resumed on Saturday.</p>' +
      `<script>${embed}</script><div class="ap-readmore">Read More</div>` +
      '<p>Nearly 600 people died.</p>'
    const description = `KATHMANDU, Nepal (AP) — Rescue operations resumed on Saturday.\n${embed}\nRead More\nNearly 600 people died.`
    const body = articleBody(item({ description, content }))
    expect(body).toBe('KATHMANDU, Nepal (AP) — Rescue operations resumed on Saturday.\nRead More\nNearly 600 people died.')
  })

  it('keeps a ";"-terminated bullet list and verse that come from HTML elements', () => {
    const html =
      '<p>What to pack:</p><ul><li>Bring water;</li><li>Bring food;</li><li>Bring a map;</li></ul>' +
      '<pre>Roses are red;\nViolets are blue;\nSugar is sweet;\nAnd so are you.</pre>'
    const body = articleBody(item({ content: html }))
    expect(body).toBe(
      'What to pack:\nBring water;\nBring food;\nBring a map;\nRoses are red;\nViolets are blue;\nSugar is sweet;\nAnd so are you.'
    )
    expect(compactStoredBody(body, 't')).toBe(body)
  })

  it('dedupes a tagless stored body whose halves differ only by entities', () => {
    const stored = 'AT&amp;T posts profit; shares rise &#8212; again.\n\nAT&T posts profit; shares rise — again.'
    expect(compactStoredBody(stored, 't')).toBe('AT&T posts profit; shares rise — again.')
  })

  it('keeps both halves of a tagless stored body when they really differ', () => {
    expect(compactStoredBody('A teaser &amp; more.\n\nThe full story.', 't')).toBe('A teaser & more.\nThe full story.')
  })

  it('drops a truncated teaser (40+ chars) that appears inside the content, not at its start', () => {
    const description = 'The company said revenue rose 12% in the third quarter, beating estimates…'
    const content =
      '<p>Photo: the company headquarters.</p><p>The company said revenue rose 12% in the third quarter, beating estimates by a wide margin.</p>'
    expect(articleBody(item({ description, content }))).toBe(
      'Photo: the company headquarters.\nThe company said revenue rose 12% in the third quarter, beating estimates by a wide margin.'
    )
  })

  it('keeps a short truncated teaser that only appears mid-content', () => {
    const body = articleBody(item({ description: 'Rates rose…', content: '<p>Analysts said Rates rose again.</p>' }))
    expect(body).toBe('Rates rose…\nAnalysts said Rates rose again.')
  })

  it('separates adjacent inline elements and strips the Google News template line', () => {
    expect(cleanHtml('<li><a href="x">Brazil</a><a href="y">Jacobin</a></li>')).toBe('Brazil Jacobin')
    expect(cleanHtml('<b>Ex</b>ample')).toBe('Example')
    const snippet = 'Three arrested after infant found  WTOCSee more headlines & perspectives on Google News'
    const html =
      '<a href="https://news.google.com/rss/articles/x" target="_blank">Three arrested after infant found</a>&nbsp;&nbsp;<font color="#6f6f6f">WTOC</font><strong><a href="https://news.google.com/stories/y">See more headlines &amp; perspectives</a> on Google News</strong>'
    expect(cleanSnippet(snippet)).toBe('Three arrested after infant found WTOC')
    expect(articleBody(item({ description: snippet, content: html }))).toBe('Three arrested after infant found WTOC')
  })

  it("keeps an image's alt text when the part has no other text", () => {
    const html = '<figure><img src="https://example.com/p.jpg" alt="Jerome Powell speaks at a press conference"/></figure>'
    expect(articleBody(item({ content: html }))).toBe('Jerome Powell speaks at a press conference')
    expect(compactStoredBody(html, 'Title')).toBe('Jerome Powell speaks at a press conference')
    // With other text, alt text is not added
    expect(cleanHtml(`<p>Text.</p>${html}`)).toBe('Text.')
  })

  it('keeps entity-escaped tags in genuine text and never strips what decoding produced', () => {
    const body = articleBody(item({ content: '<p>Use the &lt;br&gt; tag, or &lt;p&gt;, for breaks.</p>' }))
    expect(body).toBe('Use the <br> tag, or <p>, for breaks.')
    expect(cleanSnippet('Use the &lt;br&gt; tag')).toBe('Use the <br> tag')
    expect(cleanHtml('<p>a < b and <3 and x<y</p>')).toBe('a < b and <3 and x<y')
  })

  it('strips repeated WordPress footers to a fixpoint', () => {
    const footer = '<p>The post <a href="u">Fed holds</a> appeared first on <a href="s">Example</a>.</p>'
    expect(articleBody(item({ content: `<p>Text.</p>${footer}${footer}` }))).toBe('Text.')
    const onlyFooters = articleBody(item({ title: 'Fed holds', content: footer + footer }))
    expect(onlyFooters).toBe('Fed holds')
    expect(compactStoredBody(onlyFooters, 'Fed holds')).toBe(onlyFooters)
    expect(compactStoredBody(`Lead.\n\n<p>Lead. More.</p>${footer}${footer}`, 't')).toBe('Lead. More.')
  })

  it('produces clean form for shapes without tag-like text, so even an unstamped row is not re-cleaned', () => {
    const inputs = [
      WORDPRESS_CONTENT,
      'AT&amp;T &bogus; R&D',
      '<ul><li>a;</li><li>b;</li><li>c;</li></ul>',
      '<img alt="Only &amp; alt">',
      'plain\r\n\r\ntext here',
    ]
    for (const raw of inputs) {
      const once = compactStoredBody(raw, 'T')
      expect(isCleanText(once)).toBe(true)
      expect(compactStoredBody(once, 'T')).toBe(once)
      expect(isCleanText(articleBody(item({ content: raw })))).toBe(true)
    }
  })
})

// Review pass 2 shapes
describe('inline element boundaries', () => {
  it('adds a space only between two whole words in different inline elements', () => {
    expect(cleanHtml('<li><a href="x">Brazil</a><a href="y">Jacobin</a></li>')).toBe('Brazil Jacobin')
    expect(cleanHtml('<a>Headline</a>&nbsp;&nbsp;<font>BBC</font>')).toBe('Headline BBC')
    expect(cleanHtml('<p><a>BBC</a><font>See more</font></p>')).toBe('BBC See more')
    expect(cleanHtml('<p>Source: <a href="x">Reuters</a><a href="y">AP</a><cite>Wire</cite></p>')).toBe('Source: Reuters AP Wire')
  })

  it('never adds a space before punctuation', () => {
    expect(cleanHtml('<p>wireless <a href="x">earphones</a>, a case</p>')).toBe('wireless earphones, a case')
    expect(cleanHtml('<p><a href="x">Sign up here</a><strong>!</strong></p>')).toBe('Sign up here!')
    expect(cleanHtml('<p>Read <em>this</em>.</p>')).toBe('Read this.')
  })

  it('does not split words across elements: drop caps, superscripts, split spans', () => {
    expect(cleanHtml('<p><span class="dropcap">T</span><span>he market fell.</span></p>')).toBe('The market fell.')
    expect(cleanHtml('<p>x<sup>2</sup> is a square</p>')).toBe('x2 is a square')
    expect(cleanHtml('<p>x<sup>2</sup><i>i</i> term</p>')).toBe('x2i term')
    expect(cleanHtml('<b>Ex</b>ample')).toBe('Example')
  })
})

describe('escaped HTML copies', () => {
  const html =
    '<p>Iran claimed it shot down a US drone over the Strait of Hormuz.</p><p>The claim has not been confirmed.</p>'
  const escaped = html.replace(/</g, '&lt;').replace(/>/g, '&gt;')

  it('cleans a tagless part that decodes to HTML as HTML, so the copy dedupes', () => {
    expect(cleanSnippet(escaped)).toBe('Iran claimed it shot down a US drone over the Strait of Hormuz.\nThe claim has not been confirmed.')
    expect(articleBody(item({ description: escaped, content: html }))).toBe(
      'Iran claimed it shot down a US drone over the Strait of Hormuz.\nThe claim has not been confirmed.'
    )
  })

  it('dedupes a stored "HTML\\n\\nescaped HTML" body (israelnationalnews shape)', () => {
    expect(compactStoredBody(`${html}\n\n${escaped}`, 't')).toBe(
      'Iran claimed it shot down a US drone over the Strait of Hormuz.\nThe claim has not been confirmed.'
    )
  })

  it('keeps prose that merely mentions a tag', () => {
    expect(cleanSnippet('Use the &lt;br&gt; tag for a line break.')).toBe('Use the <br> tag for a line break.')
    expect(cleanSnippet('Swap &lt;b&gt; for &lt;strong&gt;.')).toBe('Swap <b> for <strong>.')
  })
})

describe('long tags of known elements', () => {
  it('drops a 14 KB player tag whose quoted config holds "<"', () => {
    const config = JSON.stringify({ html: '<div class="p">' + 'x'.repeat(13_600) + '</div>' }).replace(/"/g, '&quot;')
    const html = `<p>Before.</p><div data-player="${config}" class="player"></div><p>After.</p>`
    expect(cleanHtml(html)).toBe('Before.\nAfter.')
  })

  it('keeps garbage after an unknown "<" bounded and as text', () => {
    expect(cleanHtml(`<p>a</p><zz title="${'y'.repeat(20_000)}`)).toMatch(/^a\n<zz title="y/)
  })
})

describe('CSS/JS left as text inside the HTML part', () => {
  it('drops a Verge-style config object', () => {
    const html =
      '<p>Read our review.</p><div id="hype-desk-root"></div>\n  window.HYPE_DESK_CONFIG = {\n    productImageUrl: "https://example.com/a.avif",\n    productTitle: "Dell XPS 13",\n    longDescription:\n    "Thin and light.",\n    purchaseLinkText: "Shop At Dell"\n  };\n<p>More text.</p>'
    expect(cleanHtml(html)).toBe('Read our review.\nMore text.')
  })

  it('drops a Vox-style CSS block', () => {
    const html =
      '<p>Lead.</p>\n.c-newsletter { display: flex;\n}\n.c-newsletter__title {\nfont-size: 1rem;\nmargin: 0 auto;\n}\n<p>Body.</p>'
    expect(cleanHtml(html)).toBe('Lead.\nBody.')
  })

  it('leaves ";"-terminated lists and verse from HTML elements alone', () => {
    const html =
      '<ul><li>Bring water;</li><li>Bring food;</li><li>Bring a map;</li><li>Bring a hat;</li><li>Bring a coat;</li></ul>' +
      '<pre>Roses are red;\nViolets are blue;\nSugar is sweet;\nAnd so are you;\nThe end;</pre>'
    expect(cleanHtml(html).split('\n')).toHaveLength(10)
  })
})

describe('size cap', () => {
  it('cuts an oversized part at the last whitespace and warns once with the article', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
    const big = 'word '.repeat(420_000) + 'tail'
    const out = cleanSnippet(big, undefined, 'https://example.com/huge')
    expect(out.endsWith('word')).toBe(true)
    expect(out.length).toBeLessThanOrEqual(2_000_000)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toMatch(/https:\/\/example\.com\/huge/)
    warn.mockRestore()
  })
})

describe('escaped markup inside an HTML part (second round)', () => {
  it('strips HTML-shaped escaped markup and keeps one copy of a repeated body', () => {
    const p1 = 'The Justice Department is appealing the dismissal of its antisemitism lawsuit against Harvard.'
    const p2 = '(Our North American desk is keeping you updated until the start of Shabbat in New York.)'
    const stored =
      `<p>${p1}</p>\n<p><i>${p2}</i></p>\n\n` +
      `&lt;p&gt;${p1}&lt;/p&gt;<br/><br/>&lt;p&gt;&lt;i&gt;${p2}&lt;/i&gt;&lt;/p&gt;`
    expect(compactStoredBody(stored, 't')).toBe(`${p1}\n${p2}`)
  })

  it('dedupes a plain lead against HTML whose inline tags arrived escaped', () => {
    const lead = 'The fuel seized in the bust was not huachicol — stolen or trafficked.'
    const content = '<p>The fuel seized in the bust was not &lt;i&gt;huachicol&lt;/i&gt; — stolen or trafficked.</p><p>Read the full article.</p>'
    expect(articleBody(item({ description: lead, content }))).toBe(`${lead}\nRead the full article.`)
  })

  it('still keeps a single escaped tag mentioned in HTML prose', () => {
    expect(cleanHtml('<p>Use the &lt;br&gt; tag for a line break.</p>')).toBe('Use the <br> tag for a line break.')
  })
})

describe('long minified CSS/JS lines inside an HTML part', () => {
  it('drops a single long line of CSS rules and a JS data statement', () => {
    const css = '.ag-root{--ag-m: #3b3fb6;--ag-f: #e2552c}' + '.ag-row{display: flex;gap: 4px}'.repeat(20) + '@media (max-width: 600px){.ag-row{display: block}}'
    const js = '(window.AG = window.AG || {}).data = [' + '{"id":1,"cat":"Biopsies","m":121.32},'.repeat(10) + '{"id":2}];'
    const html = `<p>Lead.</p>\n${css}\n${js}\n<p>After.</p>`
    expect(cleanHtml(html)).toBe('Lead.\nAfter.')
  })

  it('keeps a long prose paragraph that mentions braces', () => {
    const prose = 'The function {x} was described in the paper, ' + 'and the authors explained it at length. '.repeat(8)
    expect(cleanHtml(`<p>${prose}</p>`)).toBe(prose.trim())
  })
})

// Final review shapes
describe('final review classes', () => {
  it('ends a tag with broken quoting at the first ">" instead of swallowing the text', () => {
    const html =
      '<div class="collapsible-block-title"read-more">Read more about the vote.</div><p>The council approved it.</p><p>It takes effect in May.</p>'
    expect(cleanHtml(html)).toBe('Read more about the vote.\nThe council approved it.\nIt takes effect in May.')
  })

  it('keeps tag mentions in shown code and in prose', () => {
    expect(cleanHtml('<p>The bug was a missing <code>&lt;/script&gt;</code> in the template.</p>')).toBe(
      'The bug was a missing </script> in the template.'
    )
    expect(cleanSnippet('Remember to close your &lt;/div&gt; tags.')).toBe('Remember to close your </div> tags.')
    expect(cleanHtml('<p>Remember to close your &lt;/div&gt; tags.</p>')).toBe('Remember to close your </div> tags.')
    expect(cleanHtml('<p>Wrap it as <code>&lt;b&gt;x&lt;/b&gt;</code>, then <code>&lt;i&gt;y&lt;/i&gt;</code>.</p>')).toBe(
      'Wrap it as <b>x</b>, then <i>y</i>.'
    )
  })

  it('never drops code shown in pre/code elements', () => {
    const fn = 'function add(a, b) {\n  const sum = a + b;\n  console.log(sum);\n  return sum;\n}\nwindow.add = add;'
    const html = `<p>Here is the helper:</p><pre><code>${fn}</code></pre><p>Call it twice.</p>`
    const out = cleanHtml(html)
    expect(out).toContain('function add(a, b) {')
    expect(out).toContain('return sum;')
    expect(out.endsWith('Call it twice.')).toBe(true)
    expect(out).not.toMatch(/\uE000/)
  })

  it('adds no space at span/strong/b/em/i boundaries that split a word', () => {
    expect(cleanHtml('<p>It was fan<em>tastic</em> news.</p>')).toBe('It was fantastic news.')
    expect(cleanHtml('<p><strong>Qua</strong><span>ntum</span> leap</p>')).toBe('Quantum leap')
    expect(cleanHtml('<p><a href="x">Qua</a><span>ntum</span></p>')).toBe('Quantum')
  })
})

describe('dropRepeatedHalf', () => {
  it('halves only a repeated passage of >= 2 lines and >= 150 characters per half', () => {
    const half = 'A first line of the story that is long enough to count.\nA second line that carries the rest of the passage text.\nAnd a third line, so that each copy of the passage is comfortably long.'
    expect(dropRepeatedHalf(`${half}\n${half}`)).toBe(half)
    // One-line halves and short halves stay as they are
    expect(dropRepeatedHalf('Chorus line.\nChorus line.')).toBe('Chorus line.\nChorus line.')
    expect(dropRepeatedHalf('Ho ho.\nHo.\nHo ho.\nHo.')).toBe('Ho ho.\nHo.\nHo ho.\nHo.')
  })
})

describe('escaped copy with a single inline element', () => {
  it('drops the escaped copy of an HTML part even when it is not HTML-shaped on its own', () => {
    const html = 'A US official confirms a <i>CBS</i> report that a missile attack damaged aircraft at a base.'
    const stored = `${html}\n\n${html.replace(/</g, '&lt;').replace(/>/g, '&gt;')}`
    expect(compactStoredBody(stored, 't')).toBe('A US official confirms a CBS report that a missile attack damaged aircraft at a base.')
  })

  it('keeps a tag mention as prose when the HTML part shows the same mention', () => {
    const body = articleBody(
      item({ description: 'Remember to close your &lt;/div&gt; tags.', content: '<p>Remember to close your &lt;/div&gt; tags.</p>' })
    )
    expect(body).toBe('Remember to close your </div> tags.')
  })
})
