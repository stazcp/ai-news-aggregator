// Dependency-free so client code can import it (lib/evidence/persist.ts, its
// original home, pulls in crypto, the DB client and the embedding model).

const isHighSurrogate = (c: number) => c >= 0xd800 && c <= 0xdbff
const isLowSurrogate = (c: number) => c >= 0xdc00 && c <= 0xdfff

/**
 * slice() that never cuts a surrogate pair in half.
 *
 * JS strings are UTF-16, so a fixed code-unit offset can land between the two
 * halves of a non-BMP character — any emoji. The resulting chunk ends on a lone
 * surrogate, which JSON-encodes to an invalid escape; the Neon HTTP driver
 * sends query params as JSON, so the INSERT fails with
 *   "could not parse the HTTP request body: unexpected end of hex escape".
 *
 * That alone would be a dropped article, but backfillMissingChunks re-selects
 * every zero-chunk article on the next run, so the same row fails forever and
 * takes the whole ingest with it — entity extraction and clustering never run.
 * Observed 2026-09-10 through 2026-09-13: article ev-48138 carried U+1F680 in
 * an img alt attribute at offset 1199 of a 1200-char chunk, and every scheduled
 * run failed on it for three days.
 *
 * A surrogate at a slice edge is by definition unpaired *within the slice* —
 * its partner is on the other side of the boundary — so trimming the edge is
 * always the correct repair. The character survives in the adjacent chunk.
 */
export function sliceWholeCodePoints(s: string, start: number, end: number): string {
  if (start < s.length && isLowSurrogate(s.charCodeAt(start))) start++
  if (end > start && isHighSurrogate(s.charCodeAt(end - 1))) end--
  return s.slice(start, end)
}
