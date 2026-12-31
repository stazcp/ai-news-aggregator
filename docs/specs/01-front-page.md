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

- The page opens with what it is for ("Same story, different headlines") and one sentence on how much it has read today, from real counts.
- The day's digest sits near the top, open, without a button.
- Each story says how many outlets reported it and names a few.
- Plain labels. "Breaking" and "Other" are removed.

### Look

- Dark steel, one look for everyone, with an edge: wide heavy headlines, square corners, and one loud colour (`--hot`) for what is active and what matters most.
- **Headlines (default).** The top 5 stories take turns in a comparison of up to 4 outlets' headlines. Wording only one of them uses is picked out as with a marker; what they share is grey. Each says when it was published. Below, each topic shows its first 6 stories, each with 2 contrasting headlines, and one link to all of them.
- **Bubbles.** One bubble per story, its area growing with the number of outlets, the story's picture behind the words. The most covered are on top. On a wide screen a pressed bubble shows its story beside the others; on a phone it opens it. The 24 most covered stories are bubbles, the rest a list.
- A switch at the top changes the look and keeps the topic. The address carries it (`?view=bubbles`).
- Works from 360 px wide. Topics scroll sideways on a phone.

### Looks are swappable

- `useFrontPage` holds everything the page knows and does: stories, topic, open story, refreshing, the address. It has no opinion on looks.
- A look is one component in `src/components/FrontPage/views/` that gets stories and three actions (pick a story to look at, open one, choose a topic). It does not fetch or read the address.
- Adding a look is one component and one entry in `views/index.ts`, which also adds it to the switch. The first entry is the default.
- Choosing which headlines to compare, shortening them and packing bubbles are plain functions in `src/lib/homepage/`, tested on their own and usable by any look.

### Choosing headlines

- By word overlap, with no AI: start from the most typical headline, then add the one that differs most. One headline per outlet, in the outlet's own words.
- A headline that shares too little with the others is about something else and is left out.
- Only headlines within 6 hours of the newest are compared. An older one ("2 dead", then "8 dead") would pass for a different telling.
- A shorter headline may stand in for a story's title only if it adds no word of its own, so it can't contradict it.
- It compares wording only. It says nothing about bias; that is 04.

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
- Screenshots of both looks at 390 px and 1440 px.

## Cost

No new AI calls. Fewer database reads and picture conversions than today.
