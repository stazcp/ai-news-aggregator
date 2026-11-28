-- One-sentence card summary, written by generateSummaries (storySummaries.ts)
-- from the same Groq call as the long-form summary. Nullable: cards fall back
-- to the first sentence of `summary` or the lead article's text, and the read
-- path tolerates this column not existing yet.

ALTER TABLE story_clusters ADD COLUMN IF NOT EXISTS short_summary TEXT;
