-- Storage settings: lz4 TOAST compression for the large text columns, and
-- articles.body_format, the stamp for bodies stored as clean text.
-- (No 007 here on purpose: 007_story_kind.sql is taken by fix/story-quality.)
--
-- Applies to NEW values only: rows already stored keep their pglz-compressed
-- or uncompressed datums until they are rewritten. scripts/compact-storage.ts
-- rewrites most article rows, so apply this migration BEFORE running
-- `pnpm db:compact --apply` and the rewritten bodies are compressed with lz4.
--
-- Verified on the production server (read-only catalog query, 2026-11-29):
-- PostgreSQL 18.7 on Neon lists lz4 in pg_settings.enumvals for
-- default_toast_compression, so the server is built with lz4. The syntax
-- (ALTER COLUMN … SET COMPRESSION, Postgres 14+) parses on a local Postgres 16.
-- The statements are catalog-only: no table rewrite, a brief table lock each.
--
-- lz4 — what this buys: speed, not much space. Measured on 2,008 compressed bodies
-- in a 5,202-row sample, lz4 output was ~4% smaller than the stored pglz
-- datums; on clean text it is roughly on par. pglz also refuses to compress a
-- value that does not shrink by 25%; lz4 keeps any gain.
--
-- Deliberately NOT included: ALTER TABLE articles SET (toast_tuple_target = …).
-- Postgres only runs the TOAST/compression step for a row wider than
-- TOAST_TUPLE_THRESHOLD (~2 kB, a compile-time constant); toast_tuple_target
-- only changes how far a row ALREADY over that threshold is squeezed. So a
-- lower target does not make mid-size (<2 kB) bodies compress — checked on a
-- local Postgres 16 (same heap_toast code path): 300–1,900-byte compressible
-- values stayed uncompressed with toast_tuple_target = 256, exactly as with
-- the default. For rows over 2 kB it would instead push compressed bodies out
-- of line into the TOAST table, adding chunk and index overhead per row.
--
-- Plain statements only: scripts/db-migrate.ts splits on ";" + newline and is
-- not transactional; each statement is idempotent, so a re-run is harmless.

ALTER TABLE articles ALTER COLUMN body SET COMPRESSION lz4;

ALTER TABLE articles ALTER COLUMN raw_json SET COMPRESSION lz4;

ALTER TABLE article_chunks ALTER COLUMN text SET COMPRESSION lz4;

-- 1 = body stored as clean text (set by ingest and by scripts/compact-storage.ts);
-- NULL = not cleaned (rows stored before, or restored from a backup). A stamped
-- body is never cleaned again. Nullable with no default: catalog-only, no rewrite.
ALTER TABLE articles ADD COLUMN IF NOT EXISTS body_format SMALLINT;
