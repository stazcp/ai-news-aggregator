# 06. Investing lens

**Status: later. Whether it belongs in this app is not decided.**

## Why

Staz invests for the long term and wants to know when a headline matters to what they own, without the app turning into an investing dashboard.

## One app or two

| | Same app, optional lens | Separate app |
|---|---|---|
| Event data | Shared | Has to be served to a second product |
| Focus | News stays the frame; people who do not turn it on never see it | Each app is simpler |
| Risk | Regulation touches the news product | Contained |
| Work | One product | Two |

**Recommendation:** the same app, off by default. Specs 01 to 05 do not depend on this, so it can be decided after 05.

## What we build

- A watchlist: tickers typed in by hand. Holdings and amounts are optional. No broker connection.
- One small marker on a story, only when it plausibly affects something on the list. Most stories have none.
- Tapping it shows: what could be affected and how, why, what could make this wrong, similar past events with sources, and how sure we are.
- A weekly summary of marked stories.

### Wording

| Yes | No |
|---|---|
| "Possible tailwind for chip makers" | "Buy NVDA" |
| "Could raise costs for airlines" | "Great opportunity" |
| "Similar events in the records: 3" | "Will go up" |

No target prices, no buy, sell or hold, no position sizes. The list of banned phrases is checked in code before anything is shown.

## How a marker is made

1. An event names a company or industry (03 stores this).
2. A stored table maps companies to tickers, industries, suppliers and customers.
3. One AI call per event, not per person, writes the possible effects by industry and company.
4. Matching to a watchlist is a plain lookup. Holdings are never sent to a model.

## Law

This is background, not legal advice.

In the US, publishers of general commentary are usually outside investment adviser registration. A 2024 ruling for Seeking Alpha held that filtering general content by a reader's portfolio did not by itself make it personal advice. Advice shaped to one person's situation, or acting on their money, is different. The design above stays on the publishing side: effects are written once for everyone and only filtered per person.

**A securities lawyer must review it before launch,** for every country where it is offered.

## Out of scope

Live prices, charts, broker links, trades, tax, day trading.

## How it is checked

- 100 markers reviewed by hand: at least 85 judged reasonable, and none that reads as advice.
- On a watchlist of 10 companies, a typical day shows at most 5 markers.
- With the lens off, no page shows or loads anything from it.

## Cost

*Estimate:* one call for each event that names a listed company, perhaps 100 a day, about $0.10 a day at the prices in 03. Price data is not needed.

## Sources

- [Katten on the Seeking Alpha ruling](https://katten.com/insights/advisories/judge-dismisses-case-against-seeking-alpha-implications-for-publishers-of-financial-information)
- [Lowe v. SEC, 472 U.S. 181](https://www.govinfo.gov/content/pkg/USREPORTS-472/pdf/USREPORTS-472-181.pdf)
