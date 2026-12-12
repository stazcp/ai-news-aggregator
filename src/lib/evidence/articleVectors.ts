import type { NeonQueryFunction } from '@neondatabase/serverless'
import { parseVectorText } from '@/lib/clustering/embeddingMerge'
import { EMBEDDING_DIM } from './embeddings'

/**
 * The stored MiniLM vector of each article's first chunk (title + lead), for
 * the clustering-time embedding merge. One SELECT, no model calls; articles
 * without a stored (or with a malformed) vector are simply absent from the
 * map, which leaves them on the TF-IDF-only path.
 */
export async function loadArticleVectors(
  sql: NeonQueryFunction<false, false>,
  articleIds: string[]
): Promise<Map<string, Float32Array>> {
  const vectors = new Map<string, Float32Array>()
  if (articleIds.length === 0) return vectors
  const rows = (await sql`
    SELECT article_id, embedding::text AS embedding
    FROM article_chunks
    WHERE article_id = ANY(${articleIds}) AND chunk_index = 0 AND embedding IS NOT NULL
  `) as { article_id: string; embedding: string }[]
  for (const row of rows) {
    const vector = parseVectorText(row.embedding, EMBEDDING_DIM)
    if (vector) vectors.set(row.article_id, vector)
  }
  return vectors
}
