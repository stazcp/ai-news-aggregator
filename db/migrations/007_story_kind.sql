-- What kind of story a card is, set by the ingest's batched LLM classifier
-- (src/lib/clustering/storyClassifier.ts): news | sports | shopping |
-- newscast-roundup. The ranking downranks shopping and newscast roundups and
-- keeps sports out of the lead (src/lib/homepage/storyRanking.ts). Nullable:
-- NULL means "not classified yet", and every reader tolerates this column not
-- existing (to_jsonb(story_clusters) ->> 'kind'); until it exists the ingest
-- skips classification and the regex fallback detectors apply.

ALTER TABLE story_clusters ADD COLUMN IF NOT EXISTS kind TEXT
  CHECK (kind IS NULL OR kind IN ('news', 'sports', 'shopping', 'newscast-roundup'));
