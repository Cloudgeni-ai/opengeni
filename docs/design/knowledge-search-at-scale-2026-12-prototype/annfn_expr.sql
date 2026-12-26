-- Expression walker: ann_v1(embedding) (index v_expr1024, see builds.sql). The
-- walk itself never computes the distance, which would detoast the full vector
-- of every tuple it reads; only the collected chunks are measured.
--
-- Walks the HNSW index on the expression ann_v1(embedding) in distance order and returns at most
-- p_ke distinct entries the reader can see. It reads at least p_min index
-- tuples: with relaxed order pgvector returns a batch of ef_search tuples at a
-- time, so the first tuples are only as good as one batch. Every distinct
-- visible entry met in that walk is collected, and the p_ke nearest of them,
-- by the distance of the first chunk the walk found for each, are returned.
-- The stop condition is tested on every tuple, duplicates included, so the walk
-- never goes past p_ke entries once it has read p_min tuples, nor past
-- p_budget tuples. `scanned` is the walk's depth. A walk that returns fewer than
-- p_ke entries is not proof that the matches ran out: pgvector can end an
-- iterative scan at hnsw.max_scan_tuples or its memory limit without an error.
CREATE OR REPLACE FUNCTION ann_entries_expr(p_acc uuid, p_ws uuid, p_subj text, q halfvec(1024), p_ke int, p_budget int, p_min int DEFAULT 0)
RETURNS TABLE(entry_id uuid, revision_id uuid, d float8, scanned int) LANGUAGE plpgsql STABLE SET enable_seqscan=off SET enable_sort=off AS $$
DECLARE r record; walked int := 0; kept uuid[] := '{}'; kept_revision uuid[] := '{}'; kept_chunk int[] := '{}'; dropped uuid[] := '{}';
BEGIN
  FOR r IN SELECT v.entry_id AS e, v.revision_id AS rv, v.chunk_index AS ci FROM vectors v
      WHERE v.account_id=p_acc ORDER BY ann_v1(v.embedding)::halfvec(1024) <=> q LOOP
    walked := walked + 1;
    IF NOT (r.e = ANY(kept)) AND NOT (r.e = ANY(dropped)) THEN
      IF EXISTS(SELECT 1 FROM entries e WHERE e.account_id=p_acc AND e.id=r.e AND e.published_revision_id=r.rv
          AND (p_ws IS NULL OR e.scope='organization' OR (e.scope='workspace' AND e.scope_workspace_id=p_ws)
            OR (e.scope='personal' AND e.scope_subject_id=p_subj))) THEN
        kept := kept || r.e; kept_revision := kept_revision || r.rv; kept_chunk := kept_chunk || r.ci;
      ELSE dropped := dropped || r.e;
      END IF;
    END IF;
    EXIT WHEN (cardinality(kept) >= p_ke AND walked >= p_min) OR walked >= p_budget;
  END LOOP;
  -- The walk is over; sorting the few collected entries is allowed again
  -- (the function's SET restores the setting when it returns).
  PERFORM set_config('enable_sort', 'on', true);
  RETURN QUERY SELECT k.e, k.rv, (ann_v1(v.embedding)::halfvec(1024) <=> q)::float8, walked
    FROM unnest(kept, kept_revision, kept_chunk) k(e, rv, ci)
    JOIN vectors v ON v.account_id=p_acc AND v.entry_id=k.e AND v.revision_id=k.rv AND v.chunk_index=k.ci
    ORDER BY 3, 1 LIMIT p_ke;
END $$;
