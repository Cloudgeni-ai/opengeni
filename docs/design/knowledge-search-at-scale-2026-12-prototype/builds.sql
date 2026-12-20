-- Index builds and sizes at 100,000 chunks. Run after schema.sql, the gen.py load,
-- mksearch.sql and vacuum analyze; see README.md for the whole sequence.
\timing on
create or replace function ann_v1(e vector) returns halfvec(1024) language sql immutable parallel safe as $$ select case when vector_dims(e) >= 1024 then l2_normalize(subvector(e, 1, 1024))::halfvec(1024) end $$;
set maintenance_work_mem='2GB';
-- The baseline: HNSW on the stored halfvec(1024) column, which ann_entries
-- (annfn.sql) and bench.ts walk.
select now(), 'ann1024';
create index v_ann1024 on vectors using hnsw (ann halfvec_cosine_ops);
select now(), 'expr1024';
create index v_expr1024 on vectors using hnsw ((ann_v1(embedding)::halfvec(1024)) halfvec_cosine_ops);
select now(), 'h512';
create index v_h512 on vectors using hnsw ((l2_normalize(subvector(ann, 1, 512))::halfvec(512)) halfvec_cosine_ops);
select now(), 'bq1024';
create index v_bq1024 on vectors using hnsw ((binary_quantize(ann)::bit(1024)) bit_hamming_ops);
select now(), 'h3072 2GB';
create index v_h3072 on vectors using hnsw ((embedding::halfvec(3072)) halfvec_cosine_ops);
drop index v_h3072;
set maintenance_work_mem='325MB';
select now(), 'h3072 325MB';
create index v_h3072 on vectors using hnsw ((embedding::halfvec(3072)) halfvec_cosine_ops);
select relname, pg_size_pretty(pg_relation_size(oid)), pg_relation_size(oid)/100000 bytes_per_row from pg_class where relname in ('v_ann1024','v_expr1024','v_h512','v_bq1024','v_h3072');
