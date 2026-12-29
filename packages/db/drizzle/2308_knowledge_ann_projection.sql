-- deployment-mode: rolling
-- opengeni:requires-extension vector>=0.8.0
-- Knowledge vector search, step 2: the projection an approximate (HNSW) index
-- over knowledge_entry_vectors will use. It changes no search result; nothing
-- calls it until the index and the retrieval path ship.
--
-- knowledge_ann_v1 maps an OpenAI text-embedding-3 vector of at least 1,024
-- dimensions to its first 1,024, normalized, as halfvec(1024). These models are
-- trained so that a prefix of the vector is itself an embedding. Every other
-- row maps to NULL, which HNSW does not index, and stays on exact search.
--
-- The body is a parsed SQL RETURN body, not a string. PostgreSQL resolves its
-- names when the function is created and stores them by OID, so it works under
-- any caller's search_path (PostgreSQL 17 and later build indexes with
-- pg_catalog, pg_temp) and keeps working if pgvector later moves to another
-- schema. The names are still written with the extension's own schema (quoted
-- once) so creation does not depend on this migration's path either. A SET
-- search_path clause would stop the planner from inlining this SQL function
-- into each index insert. Not STRICT for the same reason: a NULL embedding
-- yields NULL.
--
-- pgvector 0.7.0 added halfvec, subvector and l2_normalize; the index needs
-- 0.8.0's iterative scans to be worth using. On an older pgvector the runner
-- leaves this file unapplied and applies it after an upgrade.
--
-- Owned by the migration owner like the other Knowledge functions. Only
-- owner-run SECURITY DEFINER code writes or searches knowledge_entry_vectors,
-- so no other role gets EXECUTE.
DO $do$
DECLARE
  x text := (
    SELECT pg_catalog.quote_ident(n.nspname)
      FROM pg_catalog.pg_extension e
      JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace
     WHERE e.extname = 'vector'
  );
BEGIN
  EXECUTE format($f$
    CREATE FUNCTION %2$I.knowledge_ann_v1(p_model text, p_dimensions integer,
                                          p_embedding %1$s.vector)
    RETURNS %1$s.halfvec(1024) LANGUAGE sql IMMUTABLE PARALLEL SAFE
    RETURN CASE WHEN p_model IN ('text-embedding-3-large', 'text-embedding-3-small')
      AND p_dimensions >= 1024
      THEN %1$s.l2_normalize(%1$s.subvector(p_embedding, 1, 1024))::%1$s.halfvec(1024)
    END
    $f$, x, current_schema());
  EXECUTE format(
    'REVOKE ALL ON FUNCTION %2$I.knowledge_ann_v1(text, integer, %1$s.vector) FROM PUBLIC',
    x, current_schema());
END $do$;
