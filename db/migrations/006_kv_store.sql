-- Request-limit counters, single-flight locks, the on-demand summary cache and
-- app settings (replaces Upstash Redis). Read and written by src/lib/cache/pgStore.ts.
-- Regular (logged) tables: on Neon an UNLOGGED table is emptied when the compute
-- restarts, which would reset the day counters and the day budget.
-- Plain IF NOT EXISTS statements only: scripts/db-migrate.ts splits on ";" + newline
-- and is not transactional, so a half-applied file is re-run as is.
-- summary_cache comes first: the summarize route reads it before any other table.

CREATE TABLE IF NOT EXISTS summary_cache (
  key        TEXT PRIMARY KEY CHECK (char_length(key) <= 512),
  summary    TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_summary_cache_expires ON summary_cache (expires_at);

CREATE TABLE IF NOT EXISTS kv_counters (
  key        TEXT PRIMARY KEY CHECK (char_length(key) <= 512),
  count      INTEGER NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_kv_counters_expires ON kv_counters (expires_at);

CREATE TABLE IF NOT EXISTS kv_locks (
  key        TEXT PRIMARY KEY CHECK (char_length(key) <= 512),
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_kv_locks_expires ON kv_locks (expires_at);

CREATE TABLE IF NOT EXISTS app_settings (
  key        TEXT PRIMARY KEY CHECK (char_length(key) <= 512),
  value      JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
