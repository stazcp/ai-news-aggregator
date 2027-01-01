# 04. Coverage comparison

**Status: later.** This was the original aim of the project.

## Why

The same event reads differently depending on the outlet. Readers want to see how, without being told what to think.

## What we build, in two steps

### Step 1. Who covered it

- On each story: outlets grouped by political leaning, by country, and by type (wire, national, local, trade).
- A line when coverage is lopsided, only when at least 8 rated outlets reported it: "Mostly reported by outlets rated right of centre."
- "Not covered by" is shown only for outlets whose feed worked in every run of the period. A broken feed must never look like silence.

### Step 2. How it was told

- At most 3 differences per story, each of one type: emphasis, omission, or wording.
- Each difference quotes the exact words of at least 2 outlets, with links. If the words are not in the stored text, it is not shown.
- Most feeds give only an excerpt. Omission is therefore claimed only between articles with at least 1,500 characters stored.

## The rating question

We have no ratings today. Options:

| Option | For | Against |
|---|---|---|
| AllSides | Known, explained method | Licensed for non-commercial use only; commercial use needs written consent. We plan a paid tier. |
| Ad Fontes | Offers data licensing | Price unknown until asked |
| Our own | No licence | We would have to defend every rating |

**Recommendation:** ship country and type first, which need no licence. Ask AllSides and Ad Fontes for a price before adding leaning. Always show whose rating it is and link to their method.

## Data

```sql
CREATE TABLE outlets (
  slug          TEXT PRIMARY KEY,   -- matches articles.source
  name          TEXT NOT NULL,
  country       TEXT,
  type          TEXT,
  leaning       TEXT,
  leaning_from  TEXT,               -- who rated it
  leaning_as_of DATE
);
```

## Out of scope

Scoring how true a story is. Scoring individual journalists. A single "bias score" for a story.

## How it is checked

- Every quoted phrase is found, character for character, in stored text.
- 30 stories reviewed by hand by someone who did not build it; at least 27 have no unfair or empty difference.

## Cost

Step 1: none. Step 2, *estimate:* the top 20 stories once a day at 4,000 tokens in and 600 out is about $0.04 a day at the prices in 03.

## Sources

- [AllSides terms of use](https://allsides.com/terms-of-use)
- [Ad Fontes data licensing](https://adfontesmedia.com/?p=91858)
