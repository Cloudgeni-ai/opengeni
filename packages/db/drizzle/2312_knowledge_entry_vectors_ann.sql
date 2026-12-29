-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
-- opengeni:requires-extension vector>=0.8.0
CREATE INDEX CONCURRENTLY IF NOT EXISTS knowledge_entry_vectors_ann ON knowledge_entry_vectors
  USING hnsw ((knowledge_ann_v1(model, dimensions, embedding)::halfvec(1024)) halfvec_cosine_ops)
  WITH (m = 16, ef_construction = 64);
