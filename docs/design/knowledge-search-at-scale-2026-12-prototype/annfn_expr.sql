CREATE OR REPLACE FUNCTION ann_entries_expr(p_acc uuid, p_ws uuid, p_subj text, q halfvec(1024), p_ke int, p_budget int, p_min int DEFAULT 0)
RETURNS TABLE(entry_id uuid, revision_id uuid, d float8, scanned int) LANGUAGE plpgsql STABLE SET enable_seqscan=off SET enable_sort=off AS $$
DECLARE r record; n int := 0; kept uuid[] := '{}'; dropped uuid[] := '{}';
BEGIN
  scanned := 0;
  FOR r IN SELECT v.entry_id AS e, v.revision_id AS rv, 0::float8 AS dist FROM vectors v
      WHERE v.account_id=p_acc ORDER BY ann_v1(v.embedding)::halfvec(1024) <=> q LOOP
    scanned := scanned + 1;
    IF NOT (r.e = ANY(kept)) AND NOT (r.e = ANY(dropped)) THEN
      IF EXISTS(SELECT 1 FROM entries e WHERE e.account_id=p_acc AND e.id=r.e AND e.published_revision_id=r.rv
          AND (p_ws IS NULL OR e.scope='organization' OR (e.scope='workspace' AND e.scope_workspace_id=p_ws)
            OR (e.scope='personal' AND e.scope_subject_id=p_subj))) THEN
        kept := kept || r.e; entry_id := r.e; revision_id := r.rv; d := r.dist; RETURN NEXT;
        EXIT WHEN cardinality(kept) >= p_ke AND scanned >= p_min;
      ELSE dropped := dropped || r.e;
      END IF;
    END IF;
    EXIT WHEN scanned >= p_budget;
  END LOOP;
  -- signal the scan depth on the last row
END $$;
