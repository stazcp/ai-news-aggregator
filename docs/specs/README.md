# Product specs

One spec per feature, built one at a time. A feature is started only when the one before it is live and Staz says go.

| # | Spec | Status | Depends on |
|---|------|--------|------------|
| 00 | [Vision](00-vision.md) | Direction. One open decision (see below) | |
| 01 | [Front page](01-front-page.md) | **Now** | |
| 02 | [Story pages](02-story-pages.md) | Next | 01 |
| 03 | [Event memory](03-event-memory.md) | Later | 02 |
| 04 | [Coverage comparison](04-coverage-comparison.md) | Later | 02; better after 03 |
| 05 | [Ask: paid agent and MCP](05-ask-agent-and-mcp.md) | Later | 03 |
| 06 | [Investing lens](06-investing-lens.md) | Later, undecided | 03, 05 |

## Open decision

**One app, or a separate investing app?** Staz raised both options and has not chosen. These specs assume one app with an optional lens because the lens needs the same event records. Specs 01 to 05 are the same either way, so the choice can wait until 05 is live.

## Rules for every spec

- Each spec says what is in, what is out, how it is checked, and what it costs.
- "Done" means checked on the live site, not merged.
- Opening a page never starts an AI call. Text a reader sees on load is already stored.
- Numbers marked *estimate* have not been measured.

The earlier plan, [`Tech_spec.md`](../../Tech_spec.md), is kept for its background on narrative divergence. Where the two differ, these specs win.
