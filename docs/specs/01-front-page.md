# 01. Front page: clear, fast, good looking

**Status: now.**

## What is wrong today

Measured on the live site on 2026-12-31.

| Problem | Evidence |
|---|---|
| Uncached visits show a blank screen | First request took 4.9 s to the first byte; the next three took 0.3 to 0.6 s. The page waits for the database before sending anything, and is never cached at the edge (`no-store`). |
| The page is heavy | 895 KB of HTML (219 KB compressed). 60 stories carry a 300-character excerpt for every article, plus 100 articles the page never shows. |
| Pictures arrive late and move things | Pictures nobody has requested yet took 0.2 to 1.3 s each. The lead collage downloads every picture a second time, at full size, to choose a layout. One publisher's pictures (UPI) fail outright. |
| Topic highlights can wait on AI | Only the whole-day summary is sent with the page. Topic summaries are requested on click. |
| Visitors do not know what it is | The page says "AI-Curated News", then the first story fills the screen. Nothing says that a story combines many outlets. |
| Labels describe the code, not the news | "Cluster", "Other", "Open 21 related stories" (they are reports of the same story), "Breaking" on whatever is first. |
| Most of the news is hidden | 4 of 60 stories are visible. The other 56 are behind a closed bar. |
| Source names are raw feed titles | "Al Jazeera – Breaking News, World News and Video from Al Jazeera". |

## What we build

### Speed

- The front page is prebuilt and served from the edge, refreshed in the background at most every 5 minutes. A failed refresh keeps the previous page.
- If the prebuilt page is more than 10 minutes old when opened, the browser fetches the current one in the background. At the top of the page it swaps in; if the reader has scrolled, a button offers the new stories instead.
- The page gets its own slim data shape: no excerpts, no unused articles, topic lists worked out on the server.
- The ingest job requests the page when it finishes, so the first reader after new stories arrive does not wait.
- Stored topic digests travel with the page. Opening a story or a topic makes no request.
- Every picture has a reserved box, so nothing moves. One download per picture, kept for 31 days. A picture that fails is replaced by the story's next one, or the story is laid out as text.

### Clarity

- A masthead with the site name, the date, and one sentence: what this is and how much it has read today, from real counts.
- The day's digest sits near the top, open, without a button.
- Each story says how many outlets reported it and names a few.
- Plain labels. "Breaking" and "Other" are removed.

### Look

- An editorial front page: one lead story, a secondary group, then a section for each topic. A busy topic shows its first 9 stories and one link to all of them.
- The lead story's words come before its picture, so the first screen says something while pictures load.
- Light and dark, following the reader's system setting.
- Works from 360 px wide. Topics scroll sideways on a phone.

### Reading a story

- A story opens in a panel over the page with the summary, pictures, and every report grouped by outlet.
- The browser's back button closes it. The address carries the story's id, so a link works while the story is on the front page. Permanent links come in 02.

## Out of scope

Permanent story pages, bias labels, accounts, search, changes to how stories are grouped or ranked.

## How it is checked

- Unit tests pass. New tests cover the slim shape, topic order, the refresh rule and picture fallback.
- Live: the first byte arrives in under 1 s with no warm-up in at least 9 of 10 spaced requests, and the response is served from the cache.
- Live: compressed page under 120 KB.
- Opening every topic and a story makes no request to `/api/summarize` when a stored text exists.
- Keyboard only: open a story, move through it, close it, and focus returns to where it was.
- Screenshots at 390 px and 1440 px, light and dark.

## Cost

No new AI calls. Fewer database reads and picture conversions than today.
