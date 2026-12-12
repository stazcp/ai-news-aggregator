Homepage top-20 cards (title + up to 3 member headlines, newest first, title
excluded) for three replay windows, exactly the input `buildTopDedupePrompt`
gets. Rebuilt from the story-quality replay (2026-12): w0 = window ending
2026-12-05T05:00Z, w1 = 2026-12-04T00:00Z, w2 = 2026-12-03T00:00Z.

Known answers:
- same event: w0 #5 + #14 (Huang hearing / transcript); w1 #1 + #3 (Senate
  hearing); w1 #2 + #16 (NSA / Big Tech encryption warning).
- different events: w2 #16 + #20 (California sues Kalshi vs New York court
  order); every other pair.

`scripts/top-dedupe-fixtures.ts` runs the production prompt and parser on them
(one Groq call per window).
