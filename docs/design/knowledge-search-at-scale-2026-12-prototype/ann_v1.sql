-- The projection used by the expression index (builds.sql) and the expression walker
-- (annfn_expr.sql). Every pgvector reference is qualified with the schema the
-- extension is installed in, read from pg_extension, because PostgreSQL 17 and later
-- run CREATE INDEX, REINDEX, VACUUM and ANALYZE with search_path set to
-- pg_catalog, pg_temp, and inlining an unqualified body then fails with
-- `type "halfvec" does not exist`. The body stays a plain SQL expression (no SET
-- clause), so the planner still inlines it and the walker's ORDER BY matches the
-- index expression. The design's function also takes the chunk's model and source
-- dimensions; this stripped-down schema has no such columns, so it checks the
-- vector's own length instead.
DO $do$
DECLARE x text := (SELECT quote_ident(n.nspname) FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
                    WHERE e.extname = 'vector');
BEGIN
  EXECUTE format($f$
    CREATE OR REPLACE FUNCTION ann_v1(e %1$s.vector) RETURNS %1$s.halfvec(1024)
    LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $b$
      SELECT CASE WHEN %1$s.vector_dims(e) >= 1024
        THEN %1$s.l2_normalize(%1$s.subvector(e, 1, 1024))::%1$s.halfvec(1024) END
    $b$ $f$, x);
END $do$;
