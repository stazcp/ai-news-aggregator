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

- One line under the name says what the page is and how many outlets it reads ("The day in photos. Open one to see how 116 outlets tell it."), from real counts.
- Each story says how many outlets reported it.
- The day's digest sits in the page, open, without a button.
- Plain labels. "Breaking" and "Other" are removed.

### Look

The photo is the page.

- **Top stories.** The 5 main stories are swiped through, one photo a screen, the headline on it. Arrows do the same on a larger screen.
- **Same story, two headlines.** Under (or beside) the photo showing, two outlets' headlines. What only one of them says is underlined. Each has its own outlet's photo when both sent one.
- **The wall.** Every other story is a photo tile, every fifth one wide.
- Topics scroll sideways on a phone and stay at the top. Works from 320 px wide.

### When a photo is missing or bad

- No photo: the headline fills the space in big type. For a top story, two outlets' headlines face each other.
- Small or blurry: shown small, like a print, beside a big headline.
- A logo, or a picture that unrelated stories share: not used.
- Another outlet's good photo always comes before any of these. A photo that fails to load gives way to the next one.
- The ingest job looks at each new photo once: its real width, how much detail its sharpest parts have, and whether it is nearly all two flat colours with hard edges. No AI. Verdicts are kept in the settings store (`photo-verdicts`), only for photos on the page.
- On 50 stock photos it caught 43 of 50 blown-up copies and wrongly marked 1 of 50 good ones. It has not been tuned on publishers' photos.
- It can't tell an old, wrong or dull photo from a good one.

### Themes

- Radar (default), Terrain and Drone: colours and a headline typeface. The layout is the same in all.
- The choice is kept in the browser and applied before the first paint.
- A theme is a block in `globals.css` and an entry in `src/lib/themes.ts`.

### Look and logic are separate

- `useFrontPage` holds everything the page knows and does: stories, topic, open story, refreshing, the address. It has no opinion on looks.
- The look is `PhotoView`. It gets stories and two actions (move to a story, open one), and does not fetch or read the address. Another look is another component with the same props.
- Choosing photos and headlines and sizing type are plain functions in `src/lib/homepage/`, tested on their own.

### Choosing headlines

- By word overlap, with no AI: start from the most typical headline, then add the one that differs most. One headline per outlet, in the outlet's own words.
- A headline that shares too little with the others is about something else and is left out.
- Only headlines within 6 hours of the newest are compared. An older one ("2 dead", then "8 dead") would pass for a different telling.
- A shorter headline may stand in for a story's title only if it adds no word of its own, so it can't contradict it.
- It compares wording only. It says nothing about bias; that is 04.

### Reading a story

- A story opens in a panel over the page with the photo and its outlet, the summary, the two headlines, and every report grouped by outlet.
- The browser's back button closes it. The address carries the story's id, so a link works while the story is on the front page. Permanent links come in 02.

## Out of scope

Permanent story pages, bias labels, accounts, search, changes to how stories are grouped or ranked.

## How it is checked

- Unit tests pass. New tests cover the slim shape, topic order, the refresh rule, photo choice and fallback, and themes.
- Live: the first byte arrives in under 1 s with no warm-up in at least 9 of 10 spaced requests, and the response is served from the cache.
- Live: page under 120 KB as a browser receives it (Brotli).
- Opening every topic and a story makes no request to `/api/summarize` when a stored text exists.
- Keyboard only: open a story, move through it, close it, and focus returns to where it was.
- Screenshots at 390 px and 1440 px in each theme, and with every photo failing.

## Cost

No new AI calls. The photo check downloads each new photo once, in the ingest job. Fewer database reads and picture conversions than today.
