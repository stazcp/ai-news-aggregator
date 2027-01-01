# 03. Event memory

**Status: later.** This is the core of the product.

## Why

The archive holds articles. Questions are about events: what happened, to whom, when, and what followed. An agent reading raw articles would be slow, costly and repetitive, because 20 outlets say the same thing.

## What we know about size

From the ingest run of 2026-12-30 23:08 UTC: 1,280 new articles took 1,296 KB of clean text, about 1 KB each, because most feeds send only an excerpt. At roughly 3 to 4 runs a day:

| | Per day | Per year |
|---|---|---|
| Article text, as today | about 4 to 5 MB | about 1.5 to 1.9 GB, before indexes |
| Event records (*estimate*: 400 a day at 1.5 KB) | 0.6 MB | about 0.2 GB |

Neon's free plan stops at 1 GB per project; the Launch plan charges $0.35 per GB-month (checked 2026-12-30). So a year of article text costs well under a dollar a month to keep.

**What follows:** compression matters for staying inside the free plan and for what an agent has to read. It is not the main cost. AI calls are. The design therefore spends one call per event and never re-reads old articles.

## What we build

### Event record

```sql
CREATE TABLE events (
  id            TEXT PRIMARY KEY,           -- 'evt-…'
  story_id      TEXT REFERENCES story_clusters(id) ON DELETE SET NULL,
  happened_on   DATE NOT NULL,
  headline      TEXT NOT NULL,              -- at most 120 characters
  what          TEXT NOT NULL,              -- at most 400 characters
  outlet_count  INT NOT NULL,
  prev_event_id TEXT REFERENCES events(id), -- the event this one follows
  embedding     halfvec(384),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE event_facts (
  event_id  TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  n         SMALLINT NOT NULL,
  fact      TEXT NOT NULL,                  -- one checkable statement
  disputed  BOOLEAN NOT NULL DEFAULT false,
  PRIMARY KEY (event_id, n)
);

CREATE TABLE event_fact_sources (
  event_id TEXT NOT NULL,
  n        SMALLINT NOT NULL,
  outlet   TEXT NOT NULL,
  url      TEXT NOT NULL,                   -- kept even if the article row goes
  PRIMARY KEY (event_id, n, url),
  FOREIGN KEY (event_id, n) REFERENCES event_facts ON DELETE CASCADE
);

CREATE TABLE event_entities (
  event_id  TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  entity_id TEXT NOT NULL REFERENCES entities(id),
  role      TEXT,                           -- actor | target | place | subject
  PRIMARY KEY (event_id, entity_id)
);
```

### Writing records

1. Once a day, after the last ingest of the UTC day, take stories that gained reports that day and have at least 3 outlets.
2. For each, send the summary, up to 8 excerpts from different outlets and the story's previous event. Ask for at most 5 facts, each naming the excerpts that support it, or "nothing new".
3. Check the answer in code: every fact cites an excerpt that was sent; every number and date in a fact appears in a cited excerpt. Drop facts that fail. No facts left means no event.
4. Link people, companies and places through the existing `entities` table.
5. Store it. A second run on the same day replaces that day's event for the story.

### Reading records

- A timeline on the story page: events in order, each fact with its sources.
- "What changed since" a date: the events after it.

### Keeping it small

Article text older than 90 days, whose story has an event, can be cut to its first 300 characters. Title, address, outlet and date are always kept. This contradicts today's written rule that article text is never changed (`README.md`, Storage), so it is **off until Staz approves it**, and it runs only after a backup.

## Out of scope

Rebuilding events for the past archive (a separate, budgeted job), predictions, cause and effect claims.

## How it is checked

- By hand on 50 events before anything is shown: at least 95% of facts are supported by their cited source, and none has a wrong number or date.
- Running the job twice gives the same number of events.
- Median record is at most 2 KB including facts and sources.

## Cost

*Estimate:* 400 calls a day at 2,000 tokens in and 400 out on `gpt-oss-120b` at $0.33 and $0.71 per million tokens (Groq prices reported on 2026-12-01) is about $0.38 a day, or $11 a month. A daily limit on calls stops it from growing. Starting with stories of 5 or more outlets would lower it.

## Sources

- [Neon pricing](https://neon.com/pricing.md)
- [Groq price change](https://pricingsaas.com/news/article/groq-raised-gpt-oss-120b-and-20b-token-prices)
