-- Write cost of one HNSW index. Inserts the same 2,000 new chunks into a copy of
-- `vectors` with only its primary key, and into a copy with the primary key and the
-- design's expression index and nothing else. It never inserts into `vectors`, which
-- after builds.sql carries five HNSW indexes. Needs schema.sql, the loaded data and
-- ann_v1.sql. The catalog query must list exactly vec_pk_pkey, vec_expr_pkey and
-- vec_expr_ann.
\timing on
CREATE TABLE vec_pk (LIKE vectors INCLUDING DEFAULTS);
ALTER TABLE vec_pk ADD PRIMARY KEY (account_id, entry_id, revision_id, chunk_index);
INSERT INTO vec_pk SELECT * FROM vectors;
CREATE TABLE vec_expr (LIKE vectors INCLUDING DEFAULTS);
ALTER TABLE vec_expr ADD PRIMARY KEY (account_id, entry_id, revision_id, chunk_index);
INSERT INTO vec_expr SELECT * FROM vectors;
SET maintenance_work_mem = '1GB';
CREATE INDEX vec_expr_ann ON vec_expr USING hnsw ((ann_v1(embedding)::halfvec(1024)) halfvec_cosine_ops);
RESET maintenance_work_mem;
VACUUM ANALYZE vec_pk;
VACUUM ANALYZE vec_expr;
SELECT c.relname, i.indexrelid::regclass FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid
  WHERE c.relname IN ('vec_pk', 'vec_expr') ORDER BY 1, 2;
SELECT pg_size_pretty(pg_relation_size('vec_expr_ann')) AS ann_index_size;
-- 2,000 new chunks (new chunk indexes of sampled entries). Each insert runs twice,
-- rolled back, with different keys; the second run has the index pages cached.
CREATE TEMP TABLE src AS SELECT * FROM vectors ORDER BY md5(entry_id::text || chunk_index) LIMIT 2000;
UPDATE src SET chunk_index = chunk_index + 1000;
BEGIN; INSERT INTO vec_pk SELECT * FROM src; ROLLBACK;
BEGIN; INSERT INTO vec_expr SELECT * FROM src; ROLLBACK;
UPDATE src SET chunk_index = chunk_index + 1000;
BEGIN; INSERT INTO vec_pk SELECT * FROM src; ROLLBACK;
BEGIN; INSERT INTO vec_expr SELECT * FROM src; ROLLBACK;
DROP TABLE vec_pk, vec_expr;
