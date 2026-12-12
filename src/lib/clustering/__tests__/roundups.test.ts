import {
  isNewscastWrapHeadline,
  isShoppingRoundupStory,
  isSportsStory,
  shoppingRoundupPattern,
} from '../roundups'

// Headlines from the 2026-11-30 production window.
describe('shopping roundup detector', () => {
  it.each([
    ['The best Cyber Monday deals you can already shop', 'bestDeals'],
    ['Nordstrom’s Cyber Monday sale is ready to shop. These are the 32 best deals we’ve found', 'bestDeals'],
    ['HexClad Pans Black Friday Sale: Save Up to $70 (2026)', 'saleEvent'],
    ['FanDuel Promo Code: Bet $5, Get $200 for CFB Rivalry Week', 'coupons'],
    ['Intel’s flagship Core i9-14900K drops to all-time low price of $359.99', 'priceDrop'],
    ['Deep sale on Dell’s XPS 13 drops the price even lower to just $499.99', 'priceDrop'],
    ['If Your Parents Never Ask For Anything For Christmas, Check Out These 35 Foolproof Gift Ideas Under $100', 'buyingGuide'],
    ['Deal | RTX 5090 gaming laptop with 32GB of DDR5 RAM gets a $1,300 discount', 'dealPost'],
  ])('flags %s', (headline, pattern) => {
    expect(shoppingRoundupPattern(headline)).toBe(pattern)
  })

  it.each([
    // news about the sales season, and deals that are not shopping
    'Black Friday sales rise nearly 6%, driven by spending on tech',
    'Americans pour $13.1B into Black Friday online shopping, beating expectations',
    'Black Friday online shopping rises to $13.1 billion in the US, Adobe Analytics data shows',
    'Zelenskyy rejects Trump’s deal that ‘makes Ukraine pay’',
    'Iran, Turkey extend gas deal to 2032',
    'Yankees sign Luis Arraez, 3-time batting champion, to $45M deal',
  ])('does not flag %s', (headline) => {
    expect(shoppingRoundupPattern(headline)).toBeNull()
  })

  it('calls a story a roundup when at least half its distinct headlines are', () => {
    expect(
      isShoppingRoundupStory([
        'The best Cyber Monday deals you can already shop',
        'Best Cyber Monday gaming monitor deals 2026',
        'Black Friday spending climbs nearly 6% with a focus on tech products',
      ])
    ).toBe(true)
    expect(
      isShoppingRoundupStory([
        'Black Friday spending climbs nearly 6% with a focus on tech products',
        'U.S. shoppers spent billions on Black Friday while seeking wide-ranging deals',
      ])
    ).toBe(false)
  })
})

// Headlines from the 2026-12-01..04 production windows.
describe('newscast wrap detector', () => {
  it.each([
    'News Wrap: Congress approves bill to force release of more Epstein records',
    'PBS News Wrap: Powerful storm brings flash floods to Southern California',
    '12/2: CBS Evening News',
    '12/2: The Takeout with Major Garrett',
    'Latest news bulletin | December 2nd, 2026 – Morning',
    'Nvidia CEO Jensen Huang testifies in public Senate hearing over suspected Chinese spy and more top headlines',
  ])('flags %s', (headline) => {
    expect(isNewscastWrapHeadline(headline)).toBe(true)
  })

  it.each([
    'House lawmakers leave marathon Huang briefing with more questions',
    "WATCH LIVE: Nvidia's Jensen Huang expected to testify in Senate hearing after alleged spy affair",
    'Ukraine war briefing: Rare Russian daylight barrage an attempt to ‘break’ Ukraine, Zelenskyy says',
    'Trump heads to Arizona to highlight jobs tied to AI boom after a week of bruising Nvidia headlines',
    'CBS News poll: Americans split on tariffs',
  ])('does not flag %s', (headline) => {
    expect(isNewscastWrapHeadline(headline)).toBe(false)
  })
})

describe('sports detector', () => {
  it('trusts a specific stored category', () => {
    expect(isSportsStory('Sports', 'Shota Imanaga agrees to contract with Rangers')).toBe(true)
    expect(isSportsStory('Technology', 'GTA VI soundtrack hits No. 1, a first for a game')).toBe(false)
  })
  it('uses the Sports topic keywords only for a generic category', () => {
    expect(isSportsStory('World News', 'NFL Week 12: Big takeaways')).toBe(true)
    expect(isSportsStory('World News', 'Pakistani astronaut returns from China')).toBe(false)
  })
})
